/**
 * The model and thinking level the user picked for each agy session, kept by the app (wave A1, rank 29). agy does not
 * keep them: after a `session/load` in a new process the session runs agy's defaults again [P, fake]. So the adapter
 * records a pick agy took, and sets it again after its own load (a restart, a restore, a reattach, a gap's reload).
 * Never written to agy's own configuration: this is the app's memory, in the profile, like the permission record
 * (`../../permissionRecord.ts`).
 *
 * Keyed by agy's session id (a UUID agy makes). An entry holds only `{model?, thinking?, at}`; one this build cannot
 * read is kept in the file as it was and reads as no choice (agy's default then shows, which is what agy runs). At
 * most {@link CHOICES_MAX} entries are kept, the oldest dropped first. A file that cannot be read is never overwritten
 * in this run; a write that fails keeps the choice in memory for this run.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const CHOICES_MAX = 500;
const VALUE_MAX = 256;

export interface AgyChoice {
  model?: string;
  thinking?: string;
}

export interface AgyChoiceStore {
  get(sessionId: string): AgyChoice | undefined;
  set(sessionId: string, choice: AgyChoice): void;
}

const value = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= VALUE_MAX && ![...v].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** Only `{model?, thinking?, at}` with text values (a thinking level only beside a model, which it belongs to). */
export function parseChoice(v: unknown): AgyChoice | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'model' && k !== 'thinking' && k !== 'at')) return undefined;
  if (o['model'] !== undefined && !value(o['model'])) return undefined;
  if (o['thinking'] !== undefined && !value(o['thinking'])) return undefined;
  if (o['at'] !== undefined && typeof o['at'] !== 'number') return undefined;
  const out: AgyChoice = {};
  if (o['model'] !== undefined) out.model = o['model'] as string;
  if (o['thinking'] !== undefined) out.thinking = o['thinking'] as string;
  return out.model !== undefined || out.thinking !== undefined ? out : undefined;
}

const atOf = (v: unknown): number => {
  const at = v && typeof v === 'object' ? (v as Record<string, unknown>)['at'] : undefined;
  return typeof at === 'number' ? at : 0;
};

function bounded(map: Map<string, unknown>): void {
  if (map.size <= CHOICES_MAX) return;
  const oldest = [...map.entries()].sort((a, b) => atOf(a[1]) - atOf(b[1])).slice(0, map.size - CHOICES_MAX);
  for (const [k] of oldest) map.delete(k);
}

const entryOf = (choice: AgyChoice, now: number): Record<string, unknown> => ({
  ...(choice.model !== undefined ? { model: choice.model } : {}),
  ...(choice.thinking !== undefined ? { thinking: choice.thinking } : {}),
  at: now,
});

/** In memory only (tests, and an app with no profile path configured). */
export function memoryAgyChoices(now: () => number = Date.now): AgyChoiceStore {
  const map = new Map<string, unknown>();
  return {
    get: (id) => parseChoice(map.get(id)),
    set: (id, c) => {
      map.delete(id);
      map.set(id, entryOf(c, now()));
      bounded(map);
    },
  };
}

/** A JSON file in the app's profile, replaced whole on every write (temp file, then rename; mode 0600). */
export function fileAgyChoices(where: () => string, now: () => number = Date.now): AgyChoiceStore {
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
    if (unreadable) return;
    const tmp = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // A temp file left by an earlier run keeps its own mode through a plain write: it is made fresh (0600).
      rmSync(tmp, { force: true });
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(load())), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, path);
    } catch {
      /* kept in memory for this run */
    }
  };
  return {
    get: (id) => parseChoice(load().get(id)),
    set: (id, c) => {
      const m = load();
      m.delete(id);
      m.set(id, entryOf(c, now()));
      bounded(m);
      save();
    },
  };
}

let where: (() => string) | null = null;
let shared: AgyChoiceStore | null = null;

/** Main names the profile's file once, at startup (`electron/main/agent/index.ts`); until then choices are kept in memory. */
export function configureAgyChoices(path: () => string): void {
  where = path;
  shared = null;
}

/** The store every agy adapter of this app shares. */
export function agyChoices(): AgyChoiceStore {
  shared ??= where ? fileAgyChoices(where) : memoryAgyChoices();
  return shared;
}
