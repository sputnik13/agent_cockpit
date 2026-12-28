/**
 * The effort each Claude or Codex agent session was started with or last changed to in its pane, by agent id: the
 * app's memory, never the harness's. Claude holds a chosen effort only in the running binary's flag layer
 * (`applyFlagSettings`), so a new binary under the same agent id (a restore after its broker went, a restart, a `/cd`)
 * runs the model's own level again, while its model comes back with the conversation. Main sets the recorded effort
 * again on such a start (`BrokerAgentManager.reapplyEffort`), only where the new session's view lists it.
 *
 * Written only by main, after the session took the value (`BrokerAgentManager.setSetting`, which the New agent
 * dialog's effort goes through too); deleted when the tab closes. An entry holds only `{effort}`; one this build
 * cannot read is kept in the file as it was and reads as no effort. A file that cannot be read is never overwritten in
 * this run; a write that fails keeps the value in memory for this run. A separate file, so an older build, which
 * neither reads nor writes it, is unaffected (docs/DESIGN.md "Agent effort record (persisted data)").
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomicSync } from '../atomicWrite';

const VALUE_MAX = 64;

export interface EffortRecord {
  get(agentId: string): string | undefined;
  set(agentId: string, effort: string): void;
  delete(agentId: string): void;
}

const isEffort = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9_-]*$/.test(v) && v.length <= VALUE_MAX;

/** Exactly `{effort}` with a level-shaped value; anything else reads as no effort. */
export function parseEffortEntry(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  return keys.length === 1 && keys[0] === 'effort' && isEffort(o['effort']) ? o['effort'] : undefined;
}

/** In memory only (tests, and a manager with no profile file). */
export function memoryEffortRecord(): EffortRecord {
  const map = new Map<string, unknown>();
  return {
    get: (id) => parseEffortEntry(map.get(id)),
    set: (id, effort) => {
      if (isEffort(effort)) map.set(id, { effort });
    },
    delete: (id) => void map.delete(id),
  };
}

/** A JSON file in the app's profile, replaced whole on every write (temp file, then rename; mode 0600). */
export function fileEffortRecord(where: () => string): EffortRecord {
  let map: Map<string, unknown> | null = null;
  let unreadable = false;
  let path = '';
  const load = (): Map<string, unknown> => {
    if (map) return map;
    map = new Map();
    path = where();
    if (!existsSync(path)) return map;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
      for (const [id, v] of Object.entries(raw)) map.set(id, v);
    } catch {
      unreadable = true;
    }
    return map;
  };
  const save = (): void => {
    if (unreadable) return; // kept in memory for this run; the file is left for the user to look at
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomicSync(path, JSON.stringify(Object.fromEntries(load())), { mode: 0o600 });
    } catch {
      /* kept in memory for this run */
    }
  };
  return {
    get: (id) => parseEffortEntry(load().get(id)),
    set: (id, effort) => {
      if (!isEffort(effort)) return;
      const m = load();
      if (parseEffortEntry(m.get(id)) === effort) return;
      m.set(id, { effort });
      save();
    },
    delete: (id) => {
      if (load().delete(id)) save();
    },
  };
}
