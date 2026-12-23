/**
 * Resume facts of this profile's agents (docs/design/unified-tabs.md "Agent panes in the mux topology" and
 * "Remembered sessions"): for each agent that has a mux pane or a remembered tab, the harness, the directory, the
 * harness's own session id and whether a turn was sent from the app. The daemon stores none of them and the helper
 * forgets a session once it is gone, so after an app restart or a helper loss an ended pane, or a tab whose session
 * host ended, would otherwise have nothing to resume from.
 *
 * Bookkeeping for the resume path, plus one mark: an agent the user CLOSED whose pane could not be destroyed then
 * (the backend was not the mux, or the daemon refused) is marked `closed`, so the next reconcile destroys that pane
 * instead of showing it ended. It never says where a pane is (the daemon does) or whether its session is alive (the
 * helper does). An entry is written when a placed session starts or reports its session id, and removed when its
 * pane is closed (or when neither a pane nor a session is left). A Resume still goes through `agent:start`, which
 * re-checks consent for the directory, so nothing read from here is trusted to start a harness.
 *
 * The same entry is also the project's MEMORY OF ITS AGENT TABS (docs/design/unified-tabs.md "Remembered sessions"):
 * an agent the app started, or found running on a connect, is marked `tab`, with the tab's title. Such an entry is
 * kept when the helper no longer has the session (its broker ended idle, or with its host), whether or not it has a
 * mux pane, and the next connect starts the session again from it (`restore.ts`). It leaves only when the user closes
 * the tab. `halted` (why it is not started again by itself) and `tries` (automatic starts since it was last seen
 * running) bound that. None of this is known to the helper: it is the app's memory alone.
 *
 * Persisted in one small JSON file in the app's user data, keyed by profile, then project, then agent id. A missing
 * file reads as empty; a file that cannot be read or parsed is renamed aside (`.corrupt-<time>`) before anything is
 * written, so another profile's entries are never replaced by an empty file (when it cannot be moved aside, nothing
 * is written). Writes are atomic through a uniquely named temporary file. Keys that are not plain own names
 * (`__proto__`, `constructor`, `prototype`) and values that are not plain objects are ignored. The tab memory is
 * optional fields of the same version-1 entry: a file written before it reads as entries without a tab (nothing is
 * started from them), and a build from before it reads the facts it knows and ignores the rest (an entry such a
 * build rewrites loses its tab mark: that session is then simply not started again). Sizes are bounded:
 * the file ({@link MAX_FILE_BYTES}), the agents of a project ({@link MAX_AGENTS_PER_PROJECT}, oldest dropped) and
 * every text field.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { AgentPaneResume } from '@shared/agent/panes';
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';

/** The harness session ids main accepts for a resume (the same rule `agent:start` applies). */
export const RESUME_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** A file larger than this is not read (kept aside like any unreadable one). */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** The agents kept per project; the oldest entries are dropped beyond it. */
export const MAX_AGENTS_PER_PROJECT = 200;
const TITLE_MAX = 200;
const HALTED_MAX = 300;
const TRIES_MAX = 99;

/** Everything kept for one agent: its resume facts and the memory of its tab. */
export interface RememberedSession extends AgentPaneResume {
  agentId: string;
  /** The session has a tab in its project: a connect starts it again when the helper no longer has it. */
  tab: boolean;
  /** What the tab was called; null when never recorded. */
  title: string | null;
  /** Why the session is not started again by itself (its harness had ended, a start failed); null when nothing stops it. */
  halted: string | null;
  /** Automatic starts since the session was last seen running. */
  tries: number;
}

/** A change to the tab memory of an agent that has an entry. */
export interface TabMemoryChange {
  title?: string;
  halted?: string | null;
  tries?: number;
  /** A mux pane was created for the agent. */
  placed?: true;
}

export interface ResumeFactsStore {
  get(projectId: string, agentId: string): AgentPaneResume | null;
  /** Everything kept for an agent; null when nothing is. */
  entry(projectId: string, agentId: string): RememberedSession | null;
  /** The project's agents that have a tab (never one the user closed), oldest first. */
  tabs(projectId: string): RememberedSession[];
  /**
   * The session has a tab: write its facts and mark it. `found` (a session the helper lists) merges them as
   * {@link record} does. `resumed` and `new` are a start that worked, so `halted` and `tries` are cleared; `new` is
   * another harness session under the same agent id, so its session id and `conversed` replace what was kept. An
   * agent the user closed stays closed (its tab is not reported).
   */
  openTab(projectId: string, agentId: string, facts: AgentPaneResume & { title?: string | null }, how?: 'found' | 'resumed' | 'new'): void;
  /** Change the tab memory of an agent that has an entry (nothing is created). */
  mark(projectId: string, agentId: string, change: TabMemoryChange): void;
  /**
   * Whether a mux pane may still exist for the agent: one was created for it, or its entry predates the tab memory
   * (then it was only ever written for a placed agent). False when there is no entry.
   */
  mayHavePane(projectId: string, agentId: string): boolean;
  /** The agent ids of a project that have an entry. */
  agents(projectId: string): string[];
  /**
   * Write what is known now. A null or invalid session id never replaces a known one (the harness may report its
   * id later; a listing before that must not erase it), and a known `conversed` or `closed` is never cleared.
   */
  record(projectId: string, agentId: string, facts: AgentPaneResume): void;
  /** A turn was sent to the session from the app (only an agent with an entry is marked). */
  noteTurn(projectId: string, agentId: string): void;
  /**
   * The user closed the agent while its pane could not be destroyed (only an agent with an entry is marked). Its tab
   * is no longer remembered.
   */
  markClosed(projectId: string, agentId: string): void;
  isClosed(projectId: string, agentId: string): boolean;
  forget(projectId: string, agentId: string): void;
}

/** One entry as the file stores it (version 1, and the facts of a version-2 entry). */
export interface StoredFacts extends AgentPaneResume {
  closed?: true;
  tab?: true;
  placed?: true;
  title?: string;
  halted?: string;
  tries?: number;
}
/** One profile's entries: project id, then agent id. */
export type Entries = Map<string, Map<string, StoredFacts>>;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const safeKey = (k: string): boolean => k.length > 0 && !UNSAFE_KEYS.has(k);
export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** One line of text, without control characters, at most `max` characters; empty reads as none. */
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const plain = [...v]
    .map((ch) => {
      const c = ch.codePointAt(0)!;
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) ? ' ' : ch;
    })
    .join('')
    .trim();
  const out = [...plain].slice(0, max).join('');
  return out.length > 0 ? out : undefined;
};

/** The stored form of an entry, in one key order (so two equal entries serialize the same); null when not valid. */
export const validFacts = (v: unknown): StoredFacts | null => {
  if (!isPlainObject(v)) return null;
  const f = v as Partial<StoredFacts>;
  if (!HARNESS_IDS.includes(f.harness as HarnessId)) return null;
  if (typeof f.cwd !== 'string' || !isAbsolute(f.cwd)) return null;
  const sessionId = typeof f.sessionId === 'string' && RESUME_ID_RE.test(f.sessionId) ? f.sessionId : null;
  const title = text(f.title, TITLE_MAX);
  const halted = text(f.halted, HALTED_MAX);
  const tries = typeof f.tries === 'number' && Number.isInteger(f.tries) && f.tries > 0 ? Math.min(f.tries, TRIES_MAX) : 0;
  return {
    harness: f.harness as HarnessId,
    cwd: f.cwd,
    sessionId,
    ...(f.conversed === true ? { conversed: true as const } : {}),
    ...(f.closed === true ? { closed: true as const } : {}),
    ...(f.tab === true ? { tab: true as const } : {}),
    ...(f.placed === true ? { placed: true as const } : {}),
    ...(title ? { title } : {}),
    ...(halted ? { halted } : {}),
    ...(tries > 0 ? { tries } : {}),
  };
};

const publicFacts = (f: StoredFacts): AgentPaneResume => ({
  harness: f.harness,
  cwd: f.cwd,
  sessionId: f.sessionId,
  ...(f.conversed ? { conversed: true as const } : {}),
});

const remembered = (agentId: string, f: StoredFacts): RememberedSession => ({
  ...publicFacts(f),
  agentId,
  tab: f.tab === true && !f.closed,
  title: f.title ?? null,
  halted: f.halted ?? null,
  tries: f.tries ?? 0,
});

const sameFacts = (a: StoredFacts, b: StoredFacts): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Keep the newest {@link MAX_AGENTS_PER_PROJECT} agents of a project (a Map keeps insertion order). */
export function bound(project: Map<string, StoredFacts>): void {
  for (const agentId of project.keys()) {
    if (project.size <= MAX_AGENTS_PER_PROJECT) return;
    project.delete(agentId);
  }
}

/** A store over `entries` (one profile's), saving through `persist` after every change. */
export function storeOver(entries: Entries, persist: () => void): ResumeFactsStore {
  const put = (projectId: string, agentId: string, next: StoredFacts): void => {
    let project = entries.get(projectId);
    if (!project) entries.set(projectId, (project = new Map()));
    project.set(agentId, next);
    bound(project);
    persist();
  };
  /** Write `raw` over an entry when it is valid and differs. */
  const change = (projectId: string, agentId: string, cur: StoredFacts | undefined, raw: Record<string, unknown>): void => {
    const next = validFacts(raw);
    if (!next || (cur && sameFacts(cur, next))) return;
    put(projectId, agentId, next);
  };
  const update = (projectId: string, agentId: string, edit: (cur: StoredFacts) => Record<string, unknown>): void => {
    const cur = entries.get(projectId)?.get(agentId);
    if (cur) change(projectId, agentId, cur, edit(cur));
  };
  /** `facts` merged over what is kept: a known session id and a known `conversed` are never cleared. */
  const merged = (cur: StoredFacts | undefined, facts: AgentPaneResume): Record<string, unknown> | null => {
    const next = validFacts({ harness: facts.harness, cwd: facts.cwd, sessionId: facts.sessionId, conversed: facts.conversed });
    if (!next) return null;
    return {
      ...cur,
      harness: next.harness,
      cwd: next.cwd,
      sessionId: next.sessionId ?? cur?.sessionId ?? null,
      conversed: next.conversed || cur?.conversed,
    };
  };
  return {
    get: (projectId, agentId) => {
      const f = entries.get(projectId)?.get(agentId);
      return f ? publicFacts(f) : null;
    },
    entry: (projectId, agentId) => {
      const f = entries.get(projectId)?.get(agentId);
      return f ? remembered(agentId, f) : null;
    },
    tabs: (projectId) =>
      [...(entries.get(projectId) ?? [])].map(([agentId, f]) => remembered(agentId, f)).filter((r) => r.tab),
    agents: (projectId) => [...(entries.get(projectId)?.keys() ?? [])],
    record: (projectId, agentId, facts) => {
      if (!safeKey(projectId) || !safeKey(agentId)) return;
      const cur = entries.get(projectId)?.get(agentId);
      const next = merged(cur, facts);
      if (next) change(projectId, agentId, cur, next);
    },
    openTab: (projectId, agentId, facts, how = 'found') => {
      if (!safeKey(projectId) || !safeKey(agentId)) return;
      const cur = entries.get(projectId)?.get(agentId);
      const next = merged(cur, facts);
      if (!next) return;
      change(projectId, agentId, cur, {
        ...next,
        // A new harness session under the id: nothing of the earlier one's is carried.
        ...(how === 'new' ? { sessionId: facts.sessionId, conversed: facts.conversed } : {}),
        tab: true,
        title: text(facts.title, TITLE_MAX) ?? cur?.title,
        ...(how === 'found' ? {} : { halted: undefined, tries: undefined }),
      });
    },
    mark: (projectId, agentId, edit) =>
      update(projectId, agentId, (cur) => ({
        ...cur,
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.halted !== undefined ? { halted: edit.halted ?? undefined } : {}),
        ...(edit.tries !== undefined ? { tries: edit.tries } : {}),
        ...(edit.placed ? { placed: true } : {}),
      })),
    mayHavePane: (projectId, agentId) => {
      const f = entries.get(projectId)?.get(agentId);
      return !!f && (f.placed === true || f.tab !== true);
    },
    noteTurn: (projectId, agentId) => update(projectId, agentId, (cur) => ({ ...cur, conversed: true })),
    markClosed: (projectId, agentId) => update(projectId, agentId, (cur) => ({ ...cur, closed: true, tab: undefined })),
    isClosed: (projectId, agentId) => entries.get(projectId)?.get(agentId)?.closed === true,
    forget: (projectId, agentId) => {
      const project = entries.get(projectId);
      if (!project?.has(agentId)) return;
      project.delete(agentId);
      if (project.size === 0) entries.delete(projectId);
      persist();
    },
  };
}

/**
 * Whether an agent of the project that ran this harness session saw a turn: a resumed session has a conversation
 * only when the session it resumes had one (a resume id alone proves nothing).
 */
export function conversedBefore(store: ResumeFactsStore, projectId: string, harness: HarnessId, sessionId: string | null): boolean {
  if (!sessionId) return false;
  return store.agents(projectId).some((agentId) => {
    const f = store.get(projectId, agentId);
    return f?.conversed === true && f.harness === harness && f.sessionId === sessionId;
  });
}

/** In memory only (tests, and a project that is not on the local mux). */
export const memoryResumeFacts = (): ResumeFactsStore => storeOver(new Map(), () => undefined);

/** Every profile's entries, as read: this profile's part is edited, the others are written back unchanged. */
export type Profiles = Map<string, Entries>;

export class UnreadableFile extends Error {}

export function parseFile(content: string): Profiles {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new UnreadableFile('too large');
  const raw: unknown = JSON.parse(content);
  if (!isPlainObject(raw)) throw new UnreadableFile('not an object');
  const profiles: Profiles = new Map();
  const rawProfiles = raw['profiles'] ?? {};
  if (!isPlainObject(rawProfiles)) throw new UnreadableFile('profiles is not an object');
  for (const [profile, projects] of Object.entries(rawProfiles)) {
    if (!safeKey(profile) || !isPlainObject(projects)) continue;
    const out: Entries = new Map();
    for (const [projectId, agents] of Object.entries(projects)) {
      if (!safeKey(projectId) || !isPlainObject(agents)) continue;
      for (const [agentId, facts] of Object.entries(agents)) {
        if (!safeKey(agentId)) continue;
        const valid = validFacts(facts);
        if (!valid) continue;
        let project = out.get(projectId);
        if (!project) out.set(projectId, (project = new Map()));
        project.set(agentId, valid);
      }
    }
    for (const project of out.values()) bound(project);
    profiles.set(profile, out);
  }
  return profiles;
}

function serialize(profiles: Profiles): string {
  const plain: Record<string, Record<string, Record<string, StoredFacts>>> = {};
  for (const [profile, entries] of profiles) {
    const projects: Record<string, Record<string, StoredFacts>> = {};
    for (const [projectId, agents] of entries) projects[projectId] = Object.fromEntries(agents);
    plain[profile] = projects;
  }
  return JSON.stringify({ version: 1, profiles: plain }, null, 2) + '\n';
}

export interface FileResumeFactsOptions {
  /**
   * The projects that still exist (the app's project list), read once when the file is first opened: this profile's
   * entries of any other project are dropped then. Null or a throw skips that prune. Another profile's entries are
   * never pruned (its projects are not known here).
   */
  projects?: () => readonly string[] | null;
  warn?: (message: string) => void;
}

/** The file at `path()` (resolved on first use), this profile's part of it. Another profile's entries are kept. */
export function fileResumeFacts(path: () => string, profileHash: () => string, options: FileResumeFactsOptions = {}): ResumeFactsStore {
  let inner: ResumeFactsStore | null = null;
  const open = (): ResumeFactsStore => {
    if (inner) return inner;
    const file = path();
    let profiles: Profiles = new Map();
    // False while an unreadable file is still in place: then nothing is written over it.
    let writable = true;
    let content: string | null = null;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') writable = keepAside(file, options.warn);
    }
    if (content !== null) {
      try {
        profiles = parseFile(content);
      } catch {
        writable = keepAside(file, options.warn);
      }
    }
    const profile = profileHash();
    let entries = profiles.get(profile);
    if (!entries) profiles.set(profile, (entries = new Map()));
    const persist = (): void => {
      if (!writable) throw new Error(`the resume facts file ${file} is unreadable and could not be kept aside; not overwriting it`);
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, serialize(profiles), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    };
    inner = storeOver(entries, persist);
    pruneProjects(entries, options, persist);
    return inner;
  };
  return {
    get: (projectId, agentId) => open().get(projectId, agentId),
    entry: (projectId, agentId) => open().entry(projectId, agentId),
    tabs: (projectId) => open().tabs(projectId),
    agents: (projectId) => open().agents(projectId),
    record: (projectId, agentId, facts) => open().record(projectId, agentId, facts),
    openTab: (projectId, agentId, facts, how) => open().openTab(projectId, agentId, facts, how),
    mark: (projectId, agentId, change) => open().mark(projectId, agentId, change),
    mayHavePane: (projectId, agentId) => open().mayHavePane(projectId, agentId),
    noteTurn: (projectId, agentId) => open().noteTurn(projectId, agentId),
    markClosed: (projectId, agentId) => open().markClosed(projectId, agentId),
    isClosed: (projectId, agentId) => open().isClosed(projectId, agentId),
    forget: (projectId, agentId) => open().forget(projectId, agentId),
  };
}

/** Rename an unreadable file aside so a later write cannot replace it. True when the path is free to write. */
export function keepAside(file: string, warn?: (message: string) => void): boolean {
  const aside = `${file}.corrupt-${Date.now()}`;
  try {
    renameSync(file, aside);
    warn?.(`agent pane resume facts file was unreadable; kept as ${aside}`);
    return true;
  } catch (err) {
    warn?.(`agent pane resume facts file is unreadable and could not be kept aside: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function pruneProjects(entries: Entries, options: FileResumeFactsOptions, persist: () => void): void {
  let projects: readonly string[] | null = null;
  try {
    projects = options.projects?.() ?? null;
  } catch {
    projects = null;
  }
  if (!projects) return;
  const known = new Set(projects);
  let changed = false;
  for (const projectId of [...entries.keys()]) {
    if (known.has(projectId)) continue;
    entries.delete(projectId);
    changed = true;
  }
  if (!changed) return;
  try {
    persist();
  } catch (err) {
    options.warn?.(`agent pane resume facts not pruned: ${err instanceof Error ? err.message : String(err)}`);
  }
}
