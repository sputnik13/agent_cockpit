import { create } from 'zustand';
import type { Location } from '@shared/hostProject/keys';
import { sameLocation } from '@shared/hostProject/panelLocation';
import type { NoteRecord, ReviewTargetKind } from '@shared/ipc/channels';
import { agentCockpit, useProjectsStore } from '../providerClient';

/** Renderer review-notes store, scoped to the active project. */
interface NotesState {
  notes: NoteRecord[];
  loading: boolean;
  /** Why the last load failed (null when it succeeded); the Notes panel shows it with Retry. */
  error: string | null;
  load: () => Promise<void>;
  add: (body: string, targetKind?: ReviewTargetKind, targetId?: string) => Promise<void>;
  /**
   * Add a note anchored to a file + 1-based line, snapshotting the line text. `location`: the Content tab's location
   * when it is not the project's home (step 4, P4.3); main records it with the note.
   */
  addLineNote: (path: string, line: number, anchorText: string, body: string, location?: Location | null) => Promise<void>;
  update: (id: number, body: string) => Promise<void>;
  /** Mark a note resolved (true) or open again (false). */
  setResolved: (id: number, resolved: boolean) => Promise<void>;
  remove: (id: number) => Promise<void>;
  exportMarkdown: () => Promise<string>;
}

function activeId(): string | null {
  return useProjectsStore.getState().activeId;
}

export const useNotesStore = create<NotesState>((set, get) => ({
  notes: [],
  loading: false,
  error: null,

  load: async () => {
    const pid = activeId();
    if (!pid) {
      set({ notes: [], error: null });
      return;
    }
    set({ loading: true });
    try {
      set({ notes: await agentCockpit.notes.list(pid), loading: false, error: null });
    } catch (err) {
      set({ loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  add: async (body, targetKind = 'project', targetId) => {
    const pid = activeId();
    if (!pid || !body.trim()) return;
    await agentCockpit.notes.create({ projectId: pid, targetKind, targetId: targetId ?? pid, body });
    await get().load();
  },

  addLineNote: async (path, line, anchorText, body, location) => {
    const pid = activeId();
    if (!pid || !body.trim()) return;
    await agentCockpit.notes.create({
      projectId: pid,
      targetKind: 'file',
      targetId: path,
      body,
      line,
      anchorText,
      ...(location ? { location } : {}),
    });
    await get().load();
  },

  update: async (id, body) => {
    await agentCockpit.notes.update(id, body);
    await get().load();
  },

  setResolved: async (id, resolved) => {
    await agentCockpit.notes.setResolved(id, resolved);
    await get().load();
  },

  remove: async (id) => {
    await agentCockpit.notes.remove(id);
    await get().load();
  },

  exportMarkdown: async () => {
    const pid = activeId();
    return pid ? agentCockpit.notes.exportMarkdown(pid) : '';
  },
}));

/** Whether a note was taken at `location` (null: the project's home, where a note carries no location). */
export function noteIsAt(note: NoteRecord, location: Location | null): boolean {
  if (!note.location) return location === null;
  return location !== null && sameLocation(note.location, location);
}

/**
 * Group a project's notes that are line-anchored to `path` by their 1-based line
 * number. Non-file, other-file, and non-line notes are excluded. Pure — the
 * content views call this over the store's `notes` to render inline threads.
 */
export function lineNotesByLine(
  notes: NoteRecord[],
  path: string,
  /**
   * The Content tab's location when it is not the project's home (null/absent: the home). Only notes taken at that
   * same location are included, so a file at one location never shows another location's notes on the same path
   * (step 4, P4.3).
   */
  location?: Location | null,
): Map<number, NoteRecord[]> {
  const byLine = new Map<number, NoteRecord[]>();
  for (const n of notes) {
    if (n.targetKind !== 'file' || n.targetId !== path || n.line == null) continue;
    if (!noteIsAt(n, location ?? null)) continue;
    const arr = byLine.get(n.line);
    if (arr) arr.push(n);
    else byLine.set(n.line, [n]);
  }
  return byLine;
}
