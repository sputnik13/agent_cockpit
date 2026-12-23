// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { NoteRecord } from '@shared/ipc/channels';

const api = vi.hoisted(() => {
  const notes = {
    list: vi.fn(),
    create: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    setResolved: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    exportMarkdown: vi.fn().mockResolvedValue('# Review notes\n'),
  };
  const fake = { notes };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { NotesPanel } from './NotesPanel';
import { useNotesStore } from './notesStore';
import { useProjectsStore } from '../providerClient';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { useToastStore } from '../ui';

const P = 'proj-notes';
let nextId = 1;
function note(over: Partial<NoteRecord>): NoteRecord {
  const id = nextId++;
  return {
    id,
    projectId: P,
    targetKind: 'file',
    targetId: 'src/api/routes.ts',
    body: `note ${id}`,
    createdAt: '2026-12-19T10:44:00.000Z',
    updatedAt: '2026-12-19T10:44:00.000Z',
    line: null,
    anchorText: null,
    resolvedAt: null,
    ...over,
  };
}

async function renderWith(notes: NoteRecord[]): Promise<void> {
  api.notes.list.mockResolvedValue(notes);
  await act(async () => {
    render(<NotesPanel />);
  });
}

beforeEach(() => {
  useProjectsStore.setState({ activeId: P });
  useNotesStore.setState({ notes: [], loading: false, error: null });
  for (const f of Object.values(api.notes)) f.mockClear();
});
afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
});

describe('NotesPanel', () => {
  it('groups notes under their file with line references, and shows only open notes at first', async () => {
    await renderWith([
      note({ line: 22, body: 'Should this route move?' }),
      note({ line: 19, body: 'Check the old path still redirects.' }),
      note({ targetId: 'docs/refunds.md', line: 8, body: 'Mention the limit.', resolvedAt: '2026-12-18T10:00:00.000Z' }),
    ]);
    const group = screen.getByRole('region', { name: 'src/api/routes.ts' });
    const rows = within(group).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('L19'),
      expect.stringContaining('L22'),
    ]);
    expect(screen.queryByText('Mention the limit.')).toBeNull();
    expect(screen.getByRole('button', { name: /Open\s*2/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Resolved\s*1/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows resolved notes when Resolved is on, marked in words, with Reopen', async () => {
    await renderWith([note({ targetId: 'docs/refunds.md', line: 8, body: 'Mention the limit.', resolvedAt: 'x' })]);
    fireEvent.click(screen.getByRole('button', { name: /Resolved\s*1/ }));
    const row = screen.getByText('Mention the limit.').closest('li')!;
    expect(within(row).getByText('Resolved')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Reopen note' }));
    });
    expect(api.notes.setResolved).toHaveBeenCalledWith(expect.any(Number), false);
  });

  it('resolves a note through the notes bridge and reloads', async () => {
    const n = note({ line: 3, body: 'Off by one' });
    await renderWith([n]);
    api.notes.list.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Resolve note' }));
    });
    expect(api.notes.setResolved).toHaveBeenCalledWith(n.id, true);
    expect(api.notes.list).toHaveBeenCalledWith(P);
  });

  it('filters by text and says when the filter hides every note, with Clear filters', async () => {
    await renderWith([note({ body: 'Check the redirect' }), note({ body: 'Rename this' })]);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter notes' }), { target: { value: 'redirect' } });
    expect(screen.getByText('Check the redirect')).toBeInTheDocument();
    expect(screen.queryByText('Rename this')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter notes' }), { target: { value: 'nothing like it' } });
    expect(screen.getByRole('status')).toHaveTextContent('No notes match');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('Rename this')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Filter notes' })).toHaveValue('');
  });

  it('says what the panel is for when there are no notes, and opens Content', async () => {
    const openPanel = vi.fn();
    useWorkspaceControlsStore.setState({ openPanel });
    await renderWith([]);
    expect(screen.getByRole('status')).toHaveTextContent('No notes yet');
    fireEvent.click(screen.getByRole('button', { name: 'Open Content' }));
    expect(openPanel).toHaveBeenCalledWith('content');
  });

  it('shows why the notes could not be read, with Retry', async () => {
    api.notes.list.mockRejectedValueOnce(new Error('database is locked'));
    await act(async () => {
      render(<NotesPanel />);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('database is locked');
    api.notes.list.mockResolvedValue([note({ body: 'back' })]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(screen.getByText('back')).toBeInTheDocument();
  });

  it('copies every note as Markdown and confirms with a toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderWith([note({})]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all notes as Markdown' }));
    });
    expect(writeText).toHaveBeenCalledWith('# Review notes\n');
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(['Copied all notes as Markdown']);
  });

  it('adds a note for the whole project from its labelled field', async () => {
    await renderWith([]);
    fireEvent.change(screen.getByLabelText('Note for the whole project'), { target: { value: 'Check limits' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add note' }));
    });
    expect(api.notes.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: P, targetKind: 'project', body: 'Check limits' }),
    );
  });
});
