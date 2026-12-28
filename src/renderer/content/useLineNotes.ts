import { useEffect, useMemo, useState } from 'react';
import { useProjectsStore } from '../providerClient';
import { lineNotesByLine, useNotesStore } from '../notes';
import type { NoteRecord } from '@shared/ipc/channels';
import { useContentLocation } from './contentLocation';

/**
 * The line-note wiring every code view shares (the diff, Raw, the folding view, rendered Markdown): the active
 * project's notes loaded once per project (so a file's anchors render with the Notes panel closed), the notes of
 * `filePath` at this tab's location keyed by line, the line being composed on, and add/remove. With no `filePath`
 * (a view with no note anchors) nothing loads, the map is empty and `addNote` does nothing.
 */
export function useLineNotes(filePath: string | null | undefined): {
  notesByLine: Map<number, NoteRecord[]>;
  composing: number | null;
  setComposing: (line: number | null) => void;
  addNote: (line: number, anchorText: string, body: string) => void;
  removeNote: (id: number) => void;
} {
  const location = useContentLocation();
  const notes = useNotesStore((s) => s.notes);
  const load = useNotesStore((s) => s.load);
  const add = useNotesStore((s) => s.addLineNote);
  const remove = useNotesStore((s) => s.remove);
  const activeId = useProjectsStore((s) => s.activeId);
  const [composing, setComposing] = useState<number | null>(null);
  const enabled = filePath != null && filePath !== '';
  useEffect(() => {
    if (enabled) void load();
  }, [enabled, activeId, load]);
  const notesByLine = useMemo(
    () => (enabled ? lineNotesByLine(notes, filePath, location) : new Map<number, NoteRecord[]>()),
    [enabled, notes, filePath, location],
  );
  return {
    notesByLine,
    composing,
    setComposing,
    addNote: (line, anchorText, body) => {
      if (enabled) void add(filePath, line, anchorText, body, location);
    },
    removeNote: (id) => void remove(id),
  };
}
