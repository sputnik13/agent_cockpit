// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const tree: Record<string, string[]> = { '': ['srv', 'home'], srv: ['stack', 'other'], 'srv/stack': ['scene_manager', 'node_modules'] };
  const fake = {
    provider: {
      listDir: vi.fn(async (rel: string) =>
        (tree[rel] ?? []).map((name) => ({ name, path: rel ? `${rel}/${name}` : name, isDir: true })),
      ),
    },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { DirectoryTree } from './DirectoryTree';

afterEach(cleanup);

describe('DirectoryTree', () => {
  it('opens the branch holding the value, lists from / on the project host, and hides node_modules', async () => {
    render(<DirectoryTree projectId="p1" value="/srv/stack" onChange={() => {}} />);
    await screen.findByText('scene_manager');
    expect(screen.queryByText('node_modules')).toBeNull();
    expect(api.provider.listDir).toHaveBeenCalledWith('', '/', 'p1');
    expect(api.provider.listDir).toHaveBeenCalledWith('srv/stack', '/', 'p1');
    expect(screen.getByText('stack').closest('[role=treeitem]')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('home').closest('[role=treeitem]')).toHaveAttribute('aria-expanded', 'false');
  });

  it('picks the clicked directory by its absolute path', async () => {
    const onChange = vi.fn();
    render(<DirectoryTree projectId="p1" value="/srv/stack" onChange={onChange} />);
    fireEvent.click(await screen.findByText('scene_manager'));
    expect(onChange).toHaveBeenCalledWith('/srv/stack/scene_manager');
    fireEvent.click(screen.getByText('other'));
    expect(onChange).toHaveBeenCalledWith('/srv/other');
  });

  it('says so when a directory cannot be listed', async () => {
    api.provider.listDir.mockRejectedValueOnce(new Error('denied'));
    render(<DirectoryTree projectId="p1" value="/" onChange={() => {}} />);
    await waitFor(() => expect(screen.getByText('cannot list this directory')).toBeInTheDocument());
  });
});
