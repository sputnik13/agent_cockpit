/**
 * Note locations (`agent_cockpit_note_locations`, migration 0017): the location (`hostId NUL root`) of a
 * review note, in a side table so `agent_cockpit_notes` is never altered and an older build keeps
 * listing and editing notes exactly as before.
 *
 * A note with no side row belongs to its project's home location. A side row whose note an older build
 * deleted is an orphan: ignored by every read (note ids are AUTOINCREMENT, so it can never attach to a
 * new note); {@link sweepOrphanNoteLocationsOn} removes such rows, but nothing in the app calls it yet.
 *
 * Written when a note is taken in a Content tab away from the project's home (`notes:create` with a location, P4.3);
 * read by `notes:list` (by location, and to label every listed note with its location) and the Markdown export, all in
 * `electron/main/ipc/index.ts`.
 */
import type Database from 'better-sqlite3';
import type { NoteRecord } from '@shared/ipc/channels';
import { parseLocationKey } from '@shared/hostProject/keys';
import { getNoteOn } from './notes';

type DB = Database.Database;

export class NoteLocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoteLocationError';
  }
}

/** Record the location of an existing note (replacing an earlier one). */
export function setNoteLocationOn(db: DB, noteId: number, locationKey: string): void {
  if (parseLocationKey(locationKey) === null) throw new NoteLocationError('not a canonical location key');
  if (!getNoteOn(db, noteId)) throw new NoteLocationError(`no note ${noteId}`);
  db.prepare(
    `INSERT INTO agent_cockpit_note_locations (note_id, location_key) VALUES (?, ?)
       ON CONFLICT(note_id) DO UPDATE SET location_key = excluded.location_key`,
  ).run(noteId, locationKey);
}

/** The stored location of a note; null when it has none (it is at its project's home). */
export function getNoteLocationOn(db: DB, noteId: number): string | null {
  const row = db
    .prepare<[number], { location_key: string }>('SELECT location_key FROM agent_cockpit_note_locations WHERE note_id = ?')
    .get(noteId);
  return row ? row.location_key : null;
}

/**
 * The notes at a location: those whose side row names it, and those with no side row whose project's
 * home is it (`homeLocationOf` answers a project's home location key, or null when it has none). Oldest
 * first, as `listNotesOn`.
 */
export function listNotesAtLocationOn(
  db: DB,
  locationKey: string,
  homeLocationOf: (projectId: string) => string | null,
): NoteRecord[] {
  const rows = db
    .prepare<[], { id: number; project_id: string; location_key: string | null }>(
      `SELECT n.id AS id, n.project_id AS project_id, l.location_key AS location_key
         FROM agent_cockpit_notes n
         LEFT JOIN agent_cockpit_note_locations l ON l.note_id = n.id
        ORDER BY n.created_at ASC, n.id ASC`,
    )
    .all();
  const homes = new Map<string, string | null>();
  const home = (projectId: string): string | null => {
    if (!homes.has(projectId)) homes.set(projectId, homeLocationOf(projectId));
    return homes.get(projectId) ?? null;
  };
  const out: NoteRecord[] = [];
  for (const r of rows) {
    const at = r.location_key ?? home(r.project_id);
    if (at !== locationKey) continue;
    const note = getNoteOn(db, r.id);
    if (note) out.push(note);
  }
  return out;
}

/** Remove side rows whose note no longer exists. Returns how many were removed. */
export function sweepOrphanNoteLocationsOn(db: DB): number {
  return db
    .prepare('DELETE FROM agent_cockpit_note_locations WHERE note_id NOT IN (SELECT id FROM agent_cockpit_notes)')
    .run().changes;
}
