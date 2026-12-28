// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

const store = vi.hoisted(() => ({
  state: { notes: [] as unknown[], load: vi.fn(), addLineNote: vi.fn(), remove: vi.fn() },
}));
vi.mock('../notes', () => ({
  useNotesStore: (sel: (s: typeof store.state) => unknown) => sel(store.state),
  lineNotesByLine: (_n: unknown, path: string) => new Map([[1, [{ id: 7, path }]]]),
}));
vi.mock('../providerClient', () => ({ useProjectsStore: (sel: (s: { activeId: string }) => unknown) => sel({ activeId: 'p' }) }));
vi.mock('./contentLocation', () => ({ useContentLocation: () => null }));

import { useLineNotes } from './useLineNotes';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useLineNotes', () => {
  it('loads the notes, keys the file notes by line and adds and removes through the store', () => {
    const { result } = renderHook(() => useLineNotes('a.ts'));
    expect(store.state.load).toHaveBeenCalledOnce();
    expect(result.current.notesByLine.get(1)).toEqual([{ id: 7, path: 'a.ts' }]);
    act(() => result.current.setComposing(3));
    expect(result.current.composing).toBe(3);
    act(() => result.current.addNote(3, 'text', 'body'));
    expect(store.state.addLineNote).toHaveBeenCalledWith('a.ts', 3, 'text', 'body', null);
    act(() => result.current.removeNote(7));
    expect(store.state.remove).toHaveBeenCalledWith(7);
  });

  it('with no file path loads nothing, shows nothing and adds nothing', () => {
    const { result } = renderHook(() => useLineNotes(undefined));
    expect(store.state.load).not.toHaveBeenCalled();
    expect(result.current.notesByLine.size).toBe(0);
    act(() => result.current.addNote(1, 't', 'b'));
    expect(store.state.addLineNote).not.toHaveBeenCalled();
  });
});
