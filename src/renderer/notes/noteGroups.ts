import type { NoteRecord } from '@shared/ipc/channels';

/** Which notes the Notes panel shows: open, resolved, or both, and a text filter. */
export interface NoteFilter {
  open: boolean;
  resolved: boolean;
  /** Matched case-insensitively against the body, the target and the line reference (`L22`). */
  text: string;
}

export interface NoteGroup {
  /**
   * Stable key: the file path for a file note, otherwise `<kind>:<target>`; a note taken at a location away from the
   * project's home (P4.3) adds that location, so the same path in two directories is two groups.
   */
  key: string;
  /** What the group heading shows: the file path, "Project", or `<kind> <target>`, then `(in <directory>)` when away. */
  label: string;
  /** True when the label is a path (shown in monospace). */
  isPath: boolean;
  notes: NoteRecord[];
}

export const isResolved = (n: NoteRecord): boolean => n.resolvedAt != null;

/** The line reference a note row shows: `L22`, or nothing for a note that is not on a line. */
export function lineRef(n: NoteRecord): string {
  return n.line != null ? `L${n.line}` : '';
}

/** Count of open and resolved notes, for the filter chips (before the text filter, so the counts stay put). */
export function countNotes(notes: NoteRecord[]): { open: number; resolved: number } {
  let resolved = 0;
  for (const n of notes) if (isResolved(n)) resolved += 1;
  return { open: notes.length - resolved, resolved };
}

/** Where a note was taken when that is not its project's home: `(in <directory>)`, the host named when not local. */
export function noteLocationLabel(n: NoteRecord): string {
  if (!n.location) return '';
  return n.location.hostId === 'local' ? `(in ${n.location.root})` : `(in ${n.location.root} on ${n.location.hostId})`;
}

function groupOf(n: NoteRecord): Omit<NoteGroup, 'notes'> {
  const at = n.location ? `@${n.location.hostId}\u0000${n.location.root}` : '';
  const where = noteLocationLabel(n);
  const suffix = where ? ` ${where}` : '';
  if (n.targetKind === 'file') return { key: `file:${n.targetId}${at}`, label: `${n.targetId}${suffix}`, isPath: true };
  if (n.targetKind === 'project') return { key: `project${at}`, label: `Project${suffix}`, isPath: false };
  return { key: `${n.targetKind}:${n.targetId}${at}`, label: `${n.targetKind} ${n.targetId}${suffix}`, isPath: false };
}

function matches(n: NoteRecord, needle: string): boolean {
  if (!needle) return true;
  const hay = `${n.body}\n${n.targetId}\n${lineRef(n)}`.toLowerCase();
  return hay.includes(needle);
}

/**
 * The notes the filter keeps, grouped under their file (or target). Project notes come first, then the other
 * groups by label; inside a group, notes are in line order (notes without a line first), then oldest first.
 */
export function groupNotes(notes: NoteRecord[], filter: NoteFilter): NoteGroup[] {
  const needle = filter.text.trim().toLowerCase();
  const groups = new Map<string, NoteGroup>();
  for (const n of notes) {
    const state = isResolved(n) ? filter.resolved : filter.open;
    if (!state || !matches(n, needle)) continue;
    const g = groupOf(n);
    const existing = groups.get(g.key);
    if (existing) existing.notes.push(n);
    else groups.set(g.key, { ...g, notes: [n] });
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.notes.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }
  return out.sort((a, b) => {
    const aProject = a.key.startsWith('project');
    const bProject = b.key.startsWith('project');
    if (aProject !== bProject) return aProject ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

/** A note's time in words: "today 10:44", "yesterday 09:02", or the date and time. */
export function noteTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const day = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return `today ${hm}`;
  if (diff === 1) return `yesterday ${hm}`;
  return `${d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} ${hm}`;
}
