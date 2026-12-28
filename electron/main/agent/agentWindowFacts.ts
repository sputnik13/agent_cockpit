/**
 * The agent tab memory, version 2 (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"): the same facts and rules as version 1 (`resumeFacts.ts`), keyed by host.
 *
 * File `agent-windows.json` in the app's user data:
 * `{ version: 2, profiles: { <profile>: { <hostId>: { <agentId>: { projectId, ...facts } } } },
 *   addresses: { <profile>: { <hostId>: { <projectId>: <typed address> | null } } }, unhomed: {...} }`.
 * The project is a field of the entry, so moving a window later rewrites one field. `addresses` is the typed address a
 * project's entries on a host were written under (what tells an identity change from an address change, below).
 * `unhomed` holds, per profile, entries of projects the app does not list (removed in an older build) found by the
 * import: kept as read, never read for behaviour, never dropped. Same atomic write, corrupt-aside and size bounds as
 * version 1; the per-project cap is per (host, project). A rewrite keeps what this build does not know: fields of an
 * entry, an entry it cannot read (a harness it does not know), other profiles and other top-level keys.
 *
 * A file of a NEWER version (its `version` is read before anything else) is read as far as its shape is this one's,
 * whatever its size or the shape of its other sections, and is never kept aside, renamed or rewritten: this build then
 * saves nothing, neither to it, nor to the older builds' file, nor to the window records (one log line). A file that
 * cannot be read at all (no readable version) is kept aside, as in version 1.
 *
 * Addressing: every method names `(projectId, agentId)`, meaning the agent on the project folder's host (`homeOf`).
 * A project's agents on ANOTHER host (a presence there) are addressed through `on(hostId)`, the same methods over that
 * host's entries; the host's typed address comes from `presenceOf`. Such an entry is never written to the older
 * builds' file (an older build would list its tab and act on it on the project's own host).
 *
 * **A host id that changed under the same address follows; a changed address stays behind.** A project's host id is
 * the host record its typed address resolves to, so an `~/.ssh/config` change (HostName, User, Port, IdentityFile)
 * gives every project of that address a new host id at the next start. Entries (and their window records) of a
 * project held under another host whose recorded typed address equals the project's current one are moved to the new
 * host id, the first time the project is addressed. Entries whose address differs (the user edited the connection, or
 * the address is not known) stay on the host they ran on, with a log line: they are not restored on the new home.
 *
 * The older-build file `agent-pane-resume.json` (version 1):
 * - **Import once**, when the new file is absent (or was unreadable and kept aside): this profile's section is read,
 *   never written; the new file is written by write-then-rename. Entries of a project the app lists go under its
 *   home host; the others are held in `unhomed`. When the home of a project cannot be read (a throw), the import is
 *   not done: nothing is marked imported, the new file is not written, and the old file stays the memory (it is still
 *   mirrored to) until a start that can read every home.
 * - **Mirror**: every change to an entry of a project that has a home is written to the old file in the version-1
 *   shape (`placed` included; the version-1 reader keeps it), for that project's home-host entries only. An entry held
 *   under another host is never written. Nothing is removed from the old file except the agent whose entry just LEFT
 *   this store (a close, or nothing can resume it): an entry left behind on another host, re-homed, unknown to this
 *   store (an older build's), another profile's section and fields this build does not know are all kept.
 * - **Facts an older build learned come in, at every start** (independent of the hash below), by the rule of
 *   `record`: a session id when this store has none, and `conversed` once either side saw a turn. When both have a
 *   session id and they differ (an older build started another harness session under the agent id), the older build's
 *   is taken only when it is demonstrably the newer one, i.e. this store's cannot be resumed (a Claude session no turn
 *   was seen in) and the older build's can; otherwise this store's is kept (its tab resumes the session it knows: the
 *   tab is never lost to the difference).
 * - **Reconcile** at open: the hash of this profile's section in a canonical form (entry presence plus harness,
 *   directory and session id: never the raw bytes, since older builds strip fields) is compared with the one recorded
 *   at the last mirror. When it differs an older build wrote the file: every entry it has that this store does not
 *   know is imported. An entry missing from the old file NEVER removes anything here (older builds drop Pi entries and
 *   strip tab fields on any write, so a removal is not evidence of a close): a tab closed in an older build may
 *   reappear, nothing is lost.
 *
 * - **A moved entry** (`moveTab`) is listed in the old file under its ORIGIN, the project its broker
 *   stores (an older build attaches only to a broker of the section's project), with its current facts: the move removes
 *   nothing there, and an older build that lists the origin shows the tab there. Facts an older build learned about it
 *   come in through that section.
 *
 * Membership: every tab that opens, is renamed, is closed while its pane could not be destroyed, or leaves is told
 * to the window registry (`windowRegistry.ts`), and each open makes sure every remembered tab has its record on its
 * project's home host.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFileAtomicSync } from '../atomicWrite';
import { resumesWithoutTurn } from '@shared/agent/types';
import {
  bound,
  isPlainObject,
  keepAside,
  MAX_AGENTS_PER_PROJECT,
  MAX_FILE_BYTES,
  parseFile,
  safeKey,
  storeOver,
  validFacts,
  type Entries,
  type RememberedSession,
  type ResumeFactsStore,
  type StoredFacts,
} from './resumeFacts';
import { sameAddress } from './agentHome';
import type { AgentWindowSink } from './windowRegistry';
import type { RemoteWindowAddress } from '../store/windows';

/** Where a project's agent sessions run: its host and, for a remote one, the typed address. */
export interface AgentHome {
  hostId: string;
  conn: RemoteWindowAddress | null;
}

/** The recorded mirror hash (`agent_cockpit_model_meta`). */
export interface MirrorMark {
  get(): string | null;
  set(hash: string): void;
}

export interface AgentWindowFactsOptions {
  /** `agent-windows.json`. */
  path: () => string;
  /** The older builds' `agent-pane-resume.json`: imported from, mirrored to, never replaced by the import. */
  legacyPath: () => string;
  profileHash: () => string;
  /** The project's home (its host and address); null for a project the app does not list or that has no home. */
  homeOf: (projectId: string) => AgentHome | null;
  /**
   * The project's presence on a host other than its home: that host and its typed address; null when the host is not
   * known. Absent: a project has agents on its home only.
   */
  presenceOf?: (projectId: string, hostId: string) => AgentHome | null;
  windows?: AgentWindowSink;
  mirrorMark?: MirrorMark;
  warn?: (message: string) => void;
}

/** The version this build writes. */
export const AGENT_WINDOWS_VERSION = 2;

type HostEntries = Map<string, Entries>;
type Address = RemoteWindowAddress | null;
/** The keys of the version-1 shape: the mirror replaces exactly these on an entry it writes. */
const V1_KEYS = ['harness', 'cwd', 'sessionId', 'conversed', 'closed', 'tab', 'placed', 'title', 'halted', 'tries'];
/** The keys of a version-2 entry this build reads; any other is kept as it is. */
const V2_KEYS = new Set(['projectId', ...V1_KEYS]);
/**
 * A moved entry's ORIGIN: the project its broker stores, under which the older builds' file keeps listing
 * it (an older build lists a tab by that file's section, and attaches only to a broker of the section's project). Kept
 * as an extra field of the entry, so an older version-2 build keeps it as it is; absent when the entry never moved (or
 * moved back to its origin).
 */
const ORIGIN_KEY = 'originProjectId';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function writeAtomic(file: string, content: string): void {
  writeFileAtomicSync(file, content, { mode: 0o600 });
}

/** The canonical form of one profile's section of the old file: what the mirror hash is over. */
export function canonicalSection(section: unknown): string {
  const rows: Array<[string, string, string, string, string | null]> = [];
  if (isPlainObject(section)) {
    for (const [projectId, agents] of Object.entries(section)) {
      if (!safeKey(projectId) || !isPlainObject(agents)) continue;
      for (const [agentId, raw] of Object.entries(agents)) {
        const f = safeKey(agentId) ? validFacts(raw) : null;
        if (f) rows.push([projectId, agentId, f.harness, f.cwd, f.sessionId]);
      }
    }
  }
  rows.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

type ReadOld = { kind: 'absent' } | { kind: 'unreadable' } | { kind: 'read'; raw: Record<string, unknown> };

function readOld(file: string): ReadOld {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  try {
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) return { kind: 'unreadable' };
    const raw: unknown = JSON.parse(content);
    if (!isPlainObject(raw) || (raw['profiles'] !== undefined && !isPlainObject(raw['profiles']))) return { kind: 'unreadable' };
    // The same reader an older build uses must accept it too.
    parseFile(content);
    return { kind: 'read', raw };
  } catch {
    return { kind: 'unreadable' };
  }
}

const sectionOf = (raw: Record<string, unknown>, profile: string): Record<string, unknown> | null => {
  const profiles = raw['profiles'];
  if (!isPlainObject(profiles)) return null;
  const section = profiles[profile];
  return isPlainObject(section) ? section : null;
};

/** A stored typed address (null for local), or undefined when it is not one. */
function readAddress(v: unknown): Address | undefined {
  if (v === null) return null;
  if (!isPlainObject(v)) return undefined;
  const { user, host, port, identityPath } = v;
  if (typeof user !== 'string' || typeof host !== 'string' || typeof port !== 'number') return undefined;
  if (identityPath !== undefined && typeof identityPath !== 'string') return undefined;
  return { user, host, port, ...(typeof identityPath === 'string' ? { identityPath } : {}) };
}

/** This profile's part of a version-2 file. */
interface Parsed {
  hosts: HostEntries;
  /** Fields of a known entry this build does not read: host id, then agent id. */
  extras: Map<string, Map<string, Record<string, unknown>>>;
  /** Entries this build cannot read (a harness it does not know): host id, then agent id, as stored. */
  foreign: Map<string, Record<string, unknown>>;
  /** As stored: project id, then agent id. */
  unhomed: Record<string, Record<string, unknown>>;
  addresses: Map<string, Map<string, Address>>;
  raw: Record<string, unknown>;
  /** Written by a newer build: read, never written. */
  newer: number | null;
}

/**
 * Read the version-2 file (or a newer one, as far as its shape is this one's). Throws when unreadable. The version is
 * read first: a file a newer build wrote never throws past that point (its size or the shape of any section is that
 * build's to judge), so it is never kept aside or rewritten; a section that is not this build's shape reads as empty.
 */
function parseV2(content: string, profile: string): Parsed {
  const raw: unknown = JSON.parse(content);
  if (!isPlainObject(raw)) throw new Error('not an object');
  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < AGENT_WINDOWS_VERSION) throw new Error('not a version-2 file');
  const newer = version > AGENT_WINDOWS_VERSION ? version : null;
  if (newer === null && Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error('too large');
  const out: Parsed = { hosts: new Map(), extras: new Map(), foreign: new Map(), unhomed: {}, addresses: new Map(), raw, newer };
  const section = (key: string): Record<string, unknown> => {
    const v = raw[key] ?? {};
    if (isPlainObject(v)) return v;
    if (newer !== null) return {};
    throw new Error(`${key} is not an object`);
  };
  const profiles = section('profiles');
  const held = section('unhomed');
  const addresses = section('addresses');
  const mine = profiles[profile];
  if (isPlainObject(mine)) {
    for (const [hostId, agents] of Object.entries(mine)) {
      if (!safeKey(hostId) || !isPlainObject(agents)) continue;
      const entries: Entries = new Map();
      for (const [agentId, v] of Object.entries(agents)) {
        if (!safeKey(agentId)) continue;
        const facts = validFacts(v);
        const projectId = isPlainObject(v) ? v['projectId'] : undefined;
        if (!facts || typeof projectId !== 'string' || !safeKey(projectId)) {
          // Not this build's to read (a newer build's harness): written back as it is.
          let kept = out.foreign.get(hostId);
          if (!kept) out.foreign.set(hostId, (kept = {}));
          kept[agentId] = v;
          continue;
        }
        let project = entries.get(projectId);
        if (!project) entries.set(projectId, (project = new Map()));
        project.set(agentId, facts);
        const extra = Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !V2_KEYS.has(k)));
        if (Object.keys(extra).length > 0) {
          let hostExtras = out.extras.get(hostId);
          if (!hostExtras) out.extras.set(hostId, (hostExtras = new Map()));
          hostExtras.set(agentId, extra);
        }
      }
      for (const project of entries.values()) bound(project);
      if (entries.size > 0) out.hosts.set(hostId, entries);
    }
  }
  const mineHeld = held[profile];
  if (isPlainObject(mineHeld)) {
    for (const [projectId, agents] of Object.entries(mineHeld)) {
      if (safeKey(projectId) && isPlainObject(agents)) out.unhomed[projectId] = { ...agents };
    }
  }
  const mineAddresses = addresses[profile];
  if (isPlainObject(mineAddresses)) {
    for (const [hostId, projects] of Object.entries(mineAddresses)) {
      if (!safeKey(hostId) || !isPlainObject(projects)) continue;
      const byProject = new Map<string, Address>();
      for (const [projectId, a] of Object.entries(projects)) {
        const address = readAddress(a);
        if (safeKey(projectId) && address !== undefined) byProject.set(projectId, address);
      }
      if (byProject.size > 0) out.addresses.set(hostId, byProject);
    }
  }
  return out;
}

/** Put an entry the old file has under `entries` (one project's map, created when missing). */
function putEntry(entries: Entries, projectId: string, agentId: string, facts: StoredFacts): void {
  let project = entries.get(projectId);
  if (!project) entries.set(projectId, (project = new Map()));
  project.set(agentId, facts);
  bound(project);
}

/** Whether a session can be resumed from these facts (as `planRestore` decides). */
const resumable = (f: StoredFacts): boolean => f.sessionId !== null && (resumesWithoutTurn(f.harness) || f.conversed === true);

/**
 * What an older build learned about an entry this store knows, merged by the rule of `record` (see the header):
 * null when nothing changes.
 */
export function mergeOlderFacts(ours: StoredFacts, theirs: StoredFacts): StoredFacts | null {
  if (ours.harness !== theirs.harness) return null;
  let sessionId = ours.sessionId;
  let conversed = ours.conversed === true;
  if (ours.sessionId === null && theirs.sessionId !== null) {
    sessionId = theirs.sessionId;
    conversed = conversed || theirs.conversed === true;
  } else if (ours.sessionId !== null && theirs.sessionId !== null && ours.sessionId !== theirs.sessionId) {
    // Another harness session under the agent id: taken only when it is demonstrably the newer one.
    if (!resumable(ours) && resumable(theirs)) {
      sessionId = theirs.sessionId;
      conversed = theirs.conversed === true;
    }
  } else if (ours.sessionId === theirs.sessionId) {
    conversed = conversed || theirs.conversed === true;
  }
  if (sessionId === ours.sessionId && conversed === (ours.conversed === true)) return null;
  const { conversed: _conversed, ...rest } = ours;
  return validFacts({ ...rest, sessionId, ...(conversed ? { conversed: true } : {}) });
}

/** The tab memory, with an explicit open (the import and the reconcile run on the first use otherwise). */
export interface AgentWindowFactsStore extends ResumeFactsStore {
  /**
   * The same store over the project's agents on `hostId` (its presence there; the project folder's host gives the
   * store itself). Nothing is read or written for a host that is not known.
   */
  on(hostId: string): ResumeFactsStore;
  /** Read the file now: import or reconcile, and make sure every remembered tab has its record. Idempotent. */
  open(): void;
  /**
   * Every harness session an agent of this profile remembers and has not closed: of every project (one the app no
   * longer lists too) on every host, entries this build cannot read as facts (another harness, a shape it rejects)
   * included, plus what the older builds' file holds for this profile. The resume list's archive/delete gate
   * (sessionActions.ts). Throws, so the gate fails closed, when what is remembered is not fully known: the import was
   * not done, the file was written by a newer build (its sections may be in a shape this build reads as empty), the
   * file could not be read (kept aside or not) and the older builds' file cannot stand in for it, or the older builds'
   * file exists but cannot be read.
   *
   * `agentId` is the tab's own: one tab can be listed more than once (its entry here and its mirror in the older
   * builds' file), so a caller that asks whether ANOTHER tab holds a session compares agent ids, never counts entries.
   */
  heldSessions(): Array<{ harness: string; sessionId: string; agentId: string }>;
  /**
   * Move an agent's tab memory from one project to another on `hostId`, the host its window record is on (step 4,
   * a window move). Only the entry's project changes; the older builds' file keeps listing it under its origin
   * (the project its broker stores), with its current facts. The source may be a project that no longer exists (an
   * orphan: its entry is under the host, or held in `unhomed` when an older build removed it). Returns false when the
   * agent has no entry of `fromProjectId` there. Throws, changing nothing, when the move cannot be saved (a newer or
   * unreadable file, the import not done), when the target has no presence on `hostId` (its home, or a host main
   * knows), or when the target already holds the most agents a project keeps.
   */
  moveTab(fromProjectId: string, toProjectId: string, agentId: string, hostId: string): boolean;
  /**
   * Forget an ORPHAN agent tab (the user forgot a window whose project is gone): its entry under `projectId` on
   * `hostId` (or held in `unhomed`) leaves, and so does its entry in the older builds' file under its origin, so its
   * harness session no longer counts as held. Returns false when there is no such entry. Throws, changing nothing,
   * when `projectId` still has a home (close the tab instead) or when the memory cannot be saved now.
   */
  forgetOrphanTab(projectId: string, agentId: string, hostId: string): boolean;
}

/** A remembered, not closed entry's harness session (none for an entry without one). */
function heldOf(f: unknown): { harness: string; sessionId: string } | null {
  if (!isPlainObject(f) || f['closed'] === true) return null;
  const { harness, sessionId } = f;
  return typeof harness === 'string' && typeof sessionId === 'string' && sessionId ? { harness, sessionId } : null;
}

export function agentWindowFacts(options: AgentWindowFactsOptions): AgentWindowFactsStore {
  interface Opened extends Parsed {
    /** The new file may be written (false: newer, unreadable and not kept aside, or the import was not done). */
    persistV2: boolean;
    /** The old file may be written (false only for a newer new file: its data may not be this build's to judge). */
    mirrorOld: boolean;
    /** The new file existed but could not be read (kept aside or not): what it held is not known. */
    lostV2?: boolean;
    file: string;
    profile: string;
    stores: Map<string, ResumeFactsStore>;
  }
  let state: Opened | null = null;
  const warned = new Set<string>();
  const warn = (m: string): void => options.warn?.(m);
  const warnOnce = (m: string): void => {
    if (warned.has(m)) return;
    warned.add(m);
    warn(m);
  };
  /** (project, host, address) combinations whose entries elsewhere were looked at. */
  const settled = new Set<string>();

  const newerText = (s: Opened): string =>
    `agent tab memory: ${s.file} was written by a newer build (version ${s.newer}); this build reads it and saves nothing to it or to the older builds' file`;

  const serializeV2 = (s: Opened): string => {
    const mine: Record<string, Record<string, unknown>> = {};
    for (const hostId of new Set([...s.hosts.keys(), ...s.foreign.keys()])) {
      const agents: Record<string, unknown> = { ...s.foreign.get(hostId) };
      const extras = s.extras.get(hostId);
      for (const [projectId, project] of s.hosts.get(hostId) ?? []) {
        for (const [agentId, f] of project) agents[agentId] = { ...extras?.get(agentId), projectId, ...f };
      }
      if (Object.keys(agents).length > 0) mine[hostId] = agents;
    }
    const addresses: Record<string, Record<string, Address>> = {};
    for (const [hostId, byProject] of s.addresses) {
      const present = [...byProject].filter(([projectId]) => s.hosts.get(hostId)?.has(projectId));
      if (present.length > 0) addresses[hostId] = Object.fromEntries(present);
    }
    const perProfile = (key: string, value: Record<string, unknown>): Record<string, unknown> | undefined => {
      const all = isPlainObject(s.raw[key]) ? { ...(s.raw[key] as Record<string, unknown>) } : {};
      if (Object.keys(value).length > 0) all[s.profile] = value;
      else delete all[s.profile];
      return Object.keys(all).length > 0 ? all : undefined;
    };
    const profiles = isPlainObject(s.raw['profiles']) ? { ...(s.raw['profiles'] as Record<string, unknown>) } : {};
    profiles[s.profile] = mine;
    const out: Record<string, unknown> = { ...s.raw, version: AGENT_WINDOWS_VERSION, profiles };
    for (const [key, value] of [
      ['addresses', addresses],
      ['unhomed', s.unhomed],
    ] as const) {
      const v = perProfile(key, value);
      if (v) out[key] = v;
      else delete out[key];
    }
    return JSON.stringify(out, null, 2) + '\n';
  };

  const persist = (s: Opened): void => {
    if (!s.persistV2) {
      warnOnce(
        s.newer !== null
          ? newerText(s)
          : `agent tab memory: ${s.file} is not written in this run (see the log line before); changes are kept in memory and in the older builds' file`,
      );
      return;
    }
    writeAtomic(s.file, serializeV2(s));
  };

  const knows = (s: Opened, agentId: string): boolean => {
    for (const entries of s.hosts.values()) for (const project of entries.values()) if (project.has(agentId)) return true;
    for (const agents of s.foreign.values()) if (agentId in agents) return true;
    for (const agents of Object.values(s.unhomed)) if (agentId in agents) return true;
    return false;
  };

  const hostMap = (s: Opened, hostId: string): Entries => {
    let entries = s.hosts.get(hostId);
    if (!entries) s.hosts.set(hostId, (entries = new Map()));
    return entries;
  };

  /** Record the address a project's entries on a host are written under. True when it changed. */
  const setAddress = (s: Opened, hostId: string, projectId: string, conn: Address): boolean => {
    let byProject = s.addresses.get(hostId);
    if (!byProject) s.addresses.set(hostId, (byProject = new Map()));
    const cur = byProject.get(projectId);
    if (cur !== undefined && sameAddress(cur, conn)) return false;
    byProject.set(projectId, conn);
    return true;
  };

  /** The home of a project; a throw is logged and reported as `failed`. */
  const homeRead = (projectId: string): { home: AgentHome | null; failed: boolean } => {
    try {
      return { home: options.homeOf(projectId), failed: false };
    } catch (err) {
      warn(`agent tab memory: the home of a project was not read: ${errorText(err)}`);
      return { home: null, failed: true };
    }
  };

  /** A project's presence on a host other than its home, or null (not known, or it could not be read). */
  const presenceRead = (projectId: string, hostId: string): AgentHome | null => {
    try {
      return options.presenceOf?.(projectId, hostId) ?? null;
    } catch (err) {
      warn(`agent tab memory: a project's presence on a host was not read: ${errorText(err)}`);
      return null;
    }
  };

  /**
   * Where `(projectId, hostId)` is: the project's home (`hostId` absent or the home's own) or its presence on another
   * host. `home` says which; null when the project has no home or the host is not known.
   */
  const placeRead = (projectId: string, hostId?: string): { place: AgentHome; home: boolean } | null => {
    const { home } = homeRead(projectId);
    if (!home) return null;
    if (hostId === undefined || hostId === home.hostId) return { place: home, home: true };
    const place = presenceRead(projectId, hostId);
    return place ? { place, home: false } : null;
  };

  /**
   * Bring entries of the old file in: all of them (the import), or those this store does not know (a reconcile). A
   * project whose home cannot be read is not taken in (`failed`), so the caller does not mark it done.
   */
  const takeIn = (s: Opened, section: Record<string, unknown>, onlyUnknown: boolean): { changed: boolean; failed: boolean } => {
    let changed = false;
    let failed = false;
    for (const [projectId, agents] of Object.entries(section)) {
      if (!safeKey(projectId) || !isPlainObject(agents)) continue;
      const read = homeRead(projectId);
      if (read.failed) {
        failed = true;
        continue;
      }
      const { home } = read;
      for (const [agentId, v] of Object.entries(agents)) {
        const facts = safeKey(agentId) ? validFacts(v) : null;
        if (!facts || (onlyUnknown && knows(s, agentId))) continue;
        if (home) {
          putEntry(hostMap(s, home.hostId), projectId, agentId, facts);
          setAddress(s, home.hostId, projectId, home.conn);
        } else {
          s.unhomed[projectId] = { ...s.unhomed[projectId], [agentId]: facts };
        }
        changed = true;
      }
    }
    return { changed, failed };
  };

  /** Facts an older build learned about entries this store knows (see the header). True when something changed. */
  const takeFacts = (s: Opened, section: Record<string, unknown>): boolean => {
    let changed = false;
    for (const [projectId, agents] of Object.entries(section)) {
      if (!safeKey(projectId) || !isPlainObject(agents)) continue;
      for (const [agentId, v] of Object.entries(agents)) {
        const theirs = safeKey(agentId) ? validFacts(v) : null;
        if (!theirs) continue;
        // The section an entry is listed under is its origin (a moved entry stays listed under it).
        for (const [hostId, entries] of s.hosts) {
          for (const [pid, project] of entries) {
            const ours = project.get(agentId);
            if (!ours || originOf(s, hostId, agentId, pid) !== projectId) continue;
            const next = mergeOlderFacts(ours, theirs);
            if (next) {
              project.set(agentId, next);
              changed = true;
            }
          }
        }
      }
    }
    return changed;
  };

  const markMirror = (section: unknown): void => {
    try {
      options.mirrorMark?.set(canonicalSection(section));
    } catch (err) {
      warn(`agent tab memory: the mirror hash was not recorded: ${errorText(err)}`);
    }
  };

  /** The address of an agent's window record: undefined when it has none (or it cannot be read). */
  const recordAddress = (agentId: string): Address | undefined => {
    try {
      return options.windows?.addressOf(agentId);
    } catch {
      return undefined;
    }
  };

  /**
   * A project's entries held under another host: those written under the project's current typed address follow it
   * to its current host id (an identity change); the others stay behind, with a log line. Once per (project, host,
   * address) per run.
   */
  const settle = (s: Opened, projectId: string, home: AgentHome): void => {
    if (s.newer !== null) return;
    const key = JSON.stringify([projectId, home.hostId, home.conn]);
    if (settled.has(key)) return;
    settled.add(key);
    const moved: string[] = [];
    let left = 0;
    let dropped = 0;
    for (const [hostId, entries] of [...s.hosts]) {
      if (hostId === home.hostId) continue;
      const project = entries.get(projectId);
      if (!project) continue;
      const written = s.addresses.get(hostId)?.get(projectId);
      for (const [agentId, facts] of [...project]) {
        const address = written !== undefined ? written : recordAddress(agentId);
        if (address === undefined || !sameAddress(address, home.conn)) {
          // The project's agents on another host it is present on are where they belong.
          if (presenceRead(projectId, hostId) === null) left += 1;
          continue;
        }
        project.delete(agentId);
        if (s.hosts.get(home.hostId)?.get(projectId)?.has(agentId)) {
          // The agent is already remembered under the project's own host: that entry is the session's own (its
          // placement, halt and tries) and is never overwritten by a copy held under a second record of that account.
          s.extras.get(hostId)?.delete(agentId);
          dropped += 1;
          continue;
        }
        putEntry(hostMap(s, home.hostId), projectId, agentId, facts);
        const extra = s.extras.get(hostId)?.get(agentId);
        if (extra) {
          s.extras.get(hostId)!.delete(agentId);
          let target = s.extras.get(home.hostId);
          if (!target) s.extras.set(home.hostId, (target = new Map()));
          target.set(agentId, extra);
        }
        moved.push(agentId);
      }
      if (project.size === 0) {
        entries.delete(projectId);
        s.addresses.get(hostId)?.delete(projectId);
      }
      // An emptied host map stays: a store cached over it (`storeOf`) must never write into a detached map. An empty
      // map is not serialized.
    }
    if (moved.length > 0 || dropped > 0) {
      if (moved.length > 0) setAddress(s, home.hostId, projectId, home.conn);
      try {
        persist(s);
      } catch (err) {
        warn(`agent tab memory not saved: ${errorText(err)}`);
      }
      if (dropped > 0) warn(`agent tab memory: ${dropped} copy(ies) of a remembered agent session held under a second host record were dropped; the session's own entry is kept`);
    }
    if (moved.length > 0) {
      for (const agentId of moved) {
        try {
          options.windows?.rehome(agentId, home.hostId, home.conn);
        } catch (err) {
          warn(`agent window record not moved to its host: ${errorText(err)}`);
        }
      }
      warn(`agent tab memory: ${moved.length} remembered agent session(s) of a project follow its unchanged address to a new host id`);
    }
    if (left > 0) {
      warn(
        `agent tab memory: ${left} remembered agent session(s) of a project stay on the host they ran on (the project's address changed, or theirs is not known); they are not restored on its current home`,
      );
    }
  };

  /** Every remembered tab of a project with a home has its window record on that home (idempotent; repairs a crash). */
  const ensureRecords = (s: Opened): void => {
    const sink = options.windows;
    if (!sink || s.newer !== null) return;
    for (const [hostId, entries] of s.hosts) {
      for (const [projectId, project] of entries) {
        // An entry held under a host the project is not present on keeps the record it got when it opened there.
        const at = placeRead(projectId, hostId);
        if (!at) continue;
        for (const [agentId, f] of project) {
          if (f.tab !== true || f.closed === true) continue;
          sink.opened({ agentId, projectId, hostId, conn: at.place.conn, directory: f.cwd, harness: f.harness, title: f.title ?? null });
          if (at.home) sink.rehome(agentId, hostId, at.place.conn);
        }
      }
    }
  };

  const open = (): Opened => {
    if (state) return state;
    const file = options.path();
    const profile = options.profileHash();
    const empty: Parsed = { hosts: new Map(), extras: new Map(), foreign: new Map(), unhomed: {}, addresses: new Map(), raw: {}, newer: null };
    let s: Opened = { ...empty, persistV2: true, mirrorOld: true, file, profile, stores: new Map() };
    let importing = false;
    let content: string | null = null;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') importing = true;
      else {
        s.lostV2 = true;
        s.persistV2 = keepAside(file, options.warn);
        importing = s.persistV2;
      }
    }
    if (content !== null) {
      try {
        s = { ...s, ...parseV2(content, profile) };
      } catch {
        s.lostV2 = true;
        s.persistV2 = keepAside(file, options.warn);
        // Kept aside: the old file is the mirror of every home-host tab, so the memory is rebuilt from it.
        importing = s.persistV2;
      }
    }
    state = s;
    if (s.newer !== null) {
      // Read only: no import or reconcile, and `settle` and `ensureRecords` below change nothing.
      s.persistV2 = false;
      s.mirrorOld = false;
      warnOnce(newerText(s));
    } else {
      takeOld(s, importing);
    }
    const projects = new Set<string>();
    for (const entries of s.hosts.values()) for (const projectId of entries.keys()) projects.add(projectId);
    for (const projectId of projects) {
      const { home } = homeRead(projectId);
      if (home) settle(s, projectId, home);
    }
    ensureRecords(s);
    return s;
  };

  /** The older builds' file at open: the import (`importing`) or the reconcile and the facts merge. */
  const takeOld = (s: Opened, importing: boolean): void => {
    const old = readOld(options.legacyPath());
    const section = old.kind === 'read' ? sectionOf(old.raw, s.profile) : null;
    if (importing) {
      if (old.kind === 'unreadable') warn('agent tab memory: the older-build resume file is unreadable; nothing imported (it is left as it is)');
      const taken = section ? takeIn(s, section, false) : { changed: false, failed: false };
      if (taken.failed) {
        // Not imported: the next start imports again (the old file stays the memory meanwhile, and is mirrored to).
        s.persistV2 = false;
        warn("agent tab memory: not imported now (the home of a project could not be read); the older builds' file stays the memory until the next start");
      } else {
        try {
          persist(s);
          if (old.kind === 'read') markMirror(section ?? {});
        } catch (err) {
          warn(`agent tab memory not imported: ${errorText(err)}`);
        }
      }
    } else if (old.kind === 'read' && section) {
      let changed = false;
      let recorded: string | null = null;
      try {
        recorded = options.mirrorMark?.get() ?? null;
      } catch {
        recorded = null;
      }
      if (options.mirrorMark && canonicalSection(section) !== recorded) {
        // An older build wrote the file since the last mirror: what it added comes in; nothing goes.
        const taken = takeIn(s, section, true);
        changed = taken.changed;
        if (!taken.failed) markMirror(section);
      }
      // What it learned about entries this store knows comes in at every start (the hash does not cover it).
      if (takeFacts(s, section)) changed = true;
      if (changed) {
        try {
          persist(s);
        } catch (err) {
          warn(`agent tab memory not reconciled: ${errorText(err)}`);
        }
      }
    }
  };

  const storeOf = (s: Opened, hostId: string): ResumeFactsStore => {
    let store = s.stores.get(hostId);
    if (!store) {
      store = storeOver(hostMap(s, hostId), () => persist(s));
      s.stores.set(hostId, store);
    }
    return store;
  };

  /**
   * The store of the host the project's sessions run on (`hostId`: its presence on another host), or null (then
   * nothing is read or written). `home` is that place: the host and the typed address its entries are written under.
   */
  const at = (projectId: string, hostId?: string): { s: Opened; home: AgentHome; store: ResumeFactsStore } | null => {
    const s = open();
    const found = placeRead(projectId, hostId);
    if (!found) return null;
    if (found.home) settle(s, projectId, found.place);
    return { s, home: found.place, store: storeOf(s, found.place.hostId) };
  };

  /**
   * Mirror the entries listed under `projectId` in the old file (plus the removal of `touched` when it left this
   * store), after a change on `hostId`. Only entries on the project folder's host of the project they are listed
   * under are written: an older build lists that section's tabs and reaches them only there, so an entry on another
   * host (a presence) is never added. With a section project the app no longer lists, an entry already in the file
   * keeps its facts current and nothing is added.
   */
  const mirror = (s: Opened, projectId: string, hostId: string, touched: string): void => {
    if (!s.mirrorOld) return;
    const legacy = options.legacyPath();
    const old = readOld(legacy);
    // An unreadable old file is an older build's to deal with: never replaced from here.
    if (old.kind === 'unreadable') return;
    const raw: Record<string, unknown> = old.kind === 'read' ? { ...old.raw } : { version: 1, profiles: {} };
    const profiles: Record<string, unknown> = isPlainObject(raw['profiles']) ? { ...raw['profiles'] } : {};
    const section: Record<string, unknown> = isPlainObject(profiles[s.profile]) ? { ...(profiles[s.profile] as Record<string, unknown>) } : {};
    const before = isPlainObject(section[projectId]) ? (section[projectId] as Record<string, unknown>) : {};
    const next: Record<string, unknown> = { ...before };
    // The entries listed under this project in the older builds' file: those whose origin it is (a moved entry stays
    // listed under its origin, wherever it is now).
    const desired = new Map<string, StoredFacts>();
    const sectionHome = homeRead(projectId).home;
    for (const [pid, project] of s.hosts.get(hostId) ?? []) {
      for (const [agentId, f] of project) {
        if (originOf(s, hostId, agentId, pid) !== projectId) continue;
        if (sectionHome ? sectionHome.hostId === hostId : agentId in before) desired.set(agentId, f);
      }
    }
    for (const [agentId, facts] of desired) {
      const kept = isPlainObject(next[agentId]) ? { ...(next[agentId] as Record<string, unknown>) } : {};
      for (const k of V1_KEYS) delete kept[k];
      next[agentId] = { ...facts, ...kept };
    }
    // Only the agent whose entry just left this store goes; anything else (left behind on another host, an older
    // build's entry this store does not know) is kept as it is.
    if (!desired.has(touched) && !knows(s, touched)) delete next[touched];
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    if (Object.keys(next).length > 0) section[projectId] = next;
    else delete section[projectId];
    profiles[s.profile] = section;
    raw['profiles'] = profiles;
    if (raw['version'] === undefined) raw['version'] = 1;
    try {
      writeAtomic(legacy, JSON.stringify(raw, null, 2) + '\n');
      markMirror(section);
    } catch (err) {
      warn(`agent tab memory not mirrored for older builds: ${errorText(err)}`);
    }
  };

  /** The project an entry is listed under in the older builds' file (its origin; see {@link ORIGIN_KEY}). */
  function originOf(s: Opened, hostId: string, agentId: string, projectId: string): string {
    const v = s.extras.get(hostId)?.get(agentId)?.[ORIGIN_KEY];
    return typeof v === 'string' && safeKey(v) ? v : projectId;
  }

  const moveTab = (fromProjectId: string, toProjectId: string, agentId: string, hostId: string): boolean => {
    const s = open();
    if (s.newer !== null) throw new Error('the agent tab memory was written by a newer build; nothing is moved');
    if (!s.persistV2) throw new Error('the agent tab memory cannot be saved now; nothing is moved');
    const toHome = homeRead(toProjectId).home;
    if (!toHome) throw new Error('the target project has no home');
    // The target's presence on the window's host: its own folder's host, or a host main knows.
    const to = placeRead(toProjectId, hostId)?.place;
    if (!to) throw new Error("the target project cannot be placed on the window's host");
    const from = homeRead(fromProjectId).home;
    if (from) settle(s, fromProjectId, from);
    settle(s, toProjectId, toHome);
    const entries = hostMap(s, hostId);
    if (fromProjectId === toProjectId) return entries.get(fromProjectId)?.has(agentId) === true;
    // An orphan an older build removed the project of: its entry was held as read in `unhomed`.
    const held = s.unhomed[fromProjectId]?.[agentId];
    if (!entries.get(fromProjectId)?.has(agentId) && held !== undefined) {
      const heldFacts = validFacts(held);
      if (!heldFacts) return false;
      const rest = { ...s.unhomed[fromProjectId] };
      delete rest[agentId];
      const unhomedBefore = s.unhomed[fromProjectId]!;
      if (Object.keys(rest).length > 0) s.unhomed[fromProjectId] = rest;
      else delete s.unhomed[fromProjectId];
      putEntry(entries, fromProjectId, agentId, heldFacts);
      try {
        return moveTab(fromProjectId, toProjectId, agentId, hostId);
      } catch (err) {
        entries.get(fromProjectId)?.delete(agentId);
        if (entries.get(fromProjectId)?.size === 0) entries.delete(fromProjectId);
        s.unhomed[fromProjectId] = unhomedBefore;
        throw err;
      }
    }
    const source = entries.get(fromProjectId);
    const facts = source?.get(agentId);
    if (!source || !facts) return false;
    if ((entries.get(toProjectId)?.size ?? 0) >= MAX_AGENTS_PER_PROJECT) {
      throw new Error('the target project already keeps the most agent tabs a project can');
    }
    const origin = originOf(s, hostId, agentId, fromProjectId);
    const sourceBefore = [...source.entries()];
    const extrasBefore = s.extras.get(hostId)?.get(agentId);
    const addressBefore = s.addresses.get(hostId)?.get(toProjectId);
    const apply = (): void => {
      source.delete(agentId);
      if (source.size === 0) entries.delete(fromProjectId);
      putEntry(entries, toProjectId, agentId, facts);
      let hostExtras = s.extras.get(hostId);
      if (!hostExtras) s.extras.set(hostId, (hostExtras = new Map()));
      const extra = { ...extrasBefore };
      if (origin === toProjectId) delete extra[ORIGIN_KEY];
      else extra[ORIGIN_KEY] = origin;
      if (Object.keys(extra).length > 0) hostExtras.set(agentId, extra);
      else hostExtras.delete(agentId);
      setAddress(s, hostId, toProjectId, to.conn);
    };
    const revert = (): void => {
      entries.get(toProjectId)?.delete(agentId);
      if (entries.get(toProjectId)?.size === 0) entries.delete(toProjectId);
      // The source as it was, in its order.
      entries.set(fromProjectId, new Map(sourceBefore));
      if (extrasBefore) s.extras.get(hostId)?.set(agentId, extrasBefore);
      else s.extras.get(hostId)?.delete(agentId);
      if (addressBefore === undefined) s.addresses.get(hostId)?.delete(toProjectId);
      else s.addresses.get(hostId)?.set(toProjectId, addressBefore);
    };
    apply();
    try {
      persist(s);
    } catch (err) {
      revert();
      throw err;
    }
    // The older builds' file: the entry stays under its origin (with its facts); nothing is removed from it.
    for (const pid of new Set([origin, fromProjectId, toProjectId])) mirror(s, pid, hostId, agentId);
    return true;
  };

  const forgetOrphanTab = (projectId: string, agentId: string, hostId: string): boolean => {
    const s = open();
    if (s.newer !== null) throw new Error('the agent tab memory was written by a newer build; nothing is forgotten');
    if (!s.persistV2) throw new Error('the agent tab memory cannot be saved now; nothing is forgotten');
    if (homeRead(projectId).home) throw new Error('the project still exists: close the tab instead');
    const origin = originOf(s, hostId, agentId, projectId);
    const entries = s.hosts.get(hostId);
    const agents = entries?.get(projectId);
    const facts = agents?.get(agentId);
    const heldBefore = s.unhomed[projectId];
    const extrasBefore = s.extras.get(hostId)?.get(agentId);
    if (facts === undefined && heldBefore?.[agentId] === undefined) return false;
    if (facts !== undefined) {
      agents!.delete(agentId);
      if (agents!.size === 0) entries!.delete(projectId);
    }
    if (heldBefore?.[agentId] !== undefined) {
      const rest = { ...heldBefore };
      delete rest[agentId];
      if (Object.keys(rest).length > 0) s.unhomed[projectId] = rest;
      else delete s.unhomed[projectId];
    }
    s.extras.get(hostId)?.delete(agentId);
    try {
      persist(s);
    } catch (err) {
      if (facts !== undefined) putEntry(hostMap(s, hostId), projectId, agentId, facts);
      if (heldBefore !== undefined) s.unhomed[projectId] = heldBefore;
      if (extrasBefore) s.extras.get(hostId)?.set(agentId, extrasBefore);
      throw err;
    }
    // The older builds' file: the entry is listed under its origin (a project that may still exist); it goes there.
    if (s.mirrorOld) {
      const legacy = options.legacyPath();
      const old = readOld(legacy);
      if (old.kind === 'read') {
        const raw: Record<string, unknown> = { ...old.raw };
        const profiles: Record<string, unknown> = isPlainObject(raw['profiles']) ? { ...raw['profiles'] } : {};
        const section: Record<string, unknown> = isPlainObject(profiles[s.profile]) ? { ...(profiles[s.profile] as Record<string, unknown>) } : {};
        let changed = false;
        for (const pid of new Set([origin, projectId])) {
          const listed = section[pid];
          if (!isPlainObject(listed) || !(agentId in listed)) continue;
          const next = { ...listed };
          delete next[agentId];
          if (Object.keys(next).length > 0) section[pid] = next;
          else delete section[pid];
          changed = true;
        }
        if (changed) {
          profiles[s.profile] = section;
          raw['profiles'] = profiles;
          try {
            writeAtomic(legacy, JSON.stringify(raw, null, 2) + '\n');
            markMirror(section);
          } catch (err) {
            warn(`a forgotten agent tab was not removed from the older builds' file: ${errorText(err)}`);
          }
        }
      }
    }
    return true;
  };

  /** Tell the registry what changed of an agent's tab. */
  const tell = (home: AgentHome, projectId: string, agentId: string, before: RememberedSession | null, after: RememberedSession | null, closed: boolean): void => {
    const sink = options.windows;
    if (!sink) return;
    if (after?.tab && !before?.tab) {
      sink.opened({ agentId, projectId, hostId: home.hostId, conn: home.conn, directory: after.cwd, harness: after.harness, title: after.title });
    } else if (after?.tab && before?.tab && (after.title !== before.title || after.cwd !== before.cwd)) {
      if (after.title !== before.title) sink.renamed(agentId, after.title);
      if (after.cwd !== before.cwd) sink.moved?.(agentId, after.cwd);
    } else if (before?.tab && after && !after.tab && closed) {
      sink.closed(agentId);
    }
    if (before && !after) sink.removed(agentId);
  };

  /** A write to one agent's entry: the registry is told and the old file mirrored when something changed. */
  const write = (projectId: string, agentId: string, op: (store: ResumeFactsStore) => void, hostId?: string): void => {
    const x = at(projectId, hostId);
    if (!x) {
      warn(
        hostId === undefined
          ? 'agent tab memory: a project with no home has no agent tabs; nothing written'
          : 'agent tab memory: the project is not known on that host; nothing written',
      );
      return;
    }
    const addressed = setAddress(x.s, x.home.hostId, projectId, x.home.conn);
    // The stored facts, not the remembered view: `placed` is not in the view and must reach the mirror too.
    const stored = (): string => JSON.stringify(x.s.hosts.get(x.home.hostId)?.get(projectId)?.get(agentId) ?? null);
    const before = x.store.entry(projectId, agentId);
    const storedBefore = stored();
    // A moved entry is listed under its origin in the older builds' file: that section is mirrored too.
    const origin = originOf(x.s, x.home.hostId, agentId, projectId);
    op(x.store);
    const after = x.store.entry(projectId, agentId);
    const closed = x.store.isClosed(projectId, agentId);
    if (stored() === storedBefore) {
      if (addressed && x.s.hosts.get(x.home.hostId)?.has(projectId)) persist(x.s);
      return;
    }
    // Under a newer file nothing is saved, the shared records included (they are that build's to keep).
    if (x.s.newer === null) tell(x.home, projectId, agentId, before, after, closed);
    mirror(x.s, projectId, x.home.hostId, agentId);
    if (origin !== projectId) mirror(x.s, origin, x.home.hostId, agentId);
  };

  const heldSessions = (): Array<{ harness: string; sessionId: string; agentId: string }> => {
    const s = open();
    // Not imported, or a file that could not be kept aside: what the memory holds is not known.
    if (s.newer === null && !s.persistV2) throw new Error('the agent tab memory is not readable now');
    if (s.newer !== null) throw new Error('the agent tab memory was written by a newer build');
    const old = readOld(options.legacyPath());
    if (old.kind === 'unreadable') throw new Error("the older builds' agent tab memory is not readable");
    // The new file was lost and nothing could be rebuilt from the older builds' file.
    if (s.lostV2 && old.kind !== 'read') throw new Error('the agent tab memory was unreadable and set aside');
    const out: Array<{ harness: string; sessionId: string; agentId: string }> = [];
    const add = (agentId: string, f: unknown): void => {
      const held = heldOf(f);
      if (held) out.push({ ...held, agentId });
    };
    for (const entries of s.hosts.values()) for (const agents of entries.values()) for (const [id, f] of agents) add(id, f);
    for (const agents of Object.values(s.unhomed)) if (isPlainObject(agents)) for (const [id, f] of Object.entries(agents)) add(id, f);
    for (const agents of s.foreign.values()) for (const [id, f] of Object.entries(agents)) add(id, f);
    // The older builds' file may hold a tab an older build opened since (its mirror lags): counted too.
    const section = old.kind === 'read' ? sectionOf(old.raw, s.profile) : null;
    for (const agents of Object.values(section ?? {})) if (isPlainObject(agents)) for (const [id, f] of Object.entries(agents)) add(id, f);
    return out;
  };

  /** The store's methods over one host's entries (`hostId` absent: the project folder's host). */
  const over = (hostId?: string): ResumeFactsStore => ({
    get: (projectId, agentId) => at(projectId, hostId)?.store.get(projectId, agentId) ?? null,
    entry: (projectId, agentId) => at(projectId, hostId)?.store.entry(projectId, agentId) ?? null,
    tabs: (projectId) => at(projectId, hostId)?.store.tabs(projectId) ?? [],
    agents: (projectId) => at(projectId, hostId)?.store.agents(projectId) ?? [],
    mayHavePane: (projectId, agentId) => at(projectId, hostId)?.store.mayHavePane(projectId, agentId) ?? false,
    isClosed: (projectId, agentId) => at(projectId, hostId)?.store.isClosed(projectId, agentId) ?? false,
    record: (projectId, agentId, facts) => write(projectId, agentId, (st) => st.record(projectId, agentId, facts), hostId),
    openTab: (projectId, agentId, facts, how) => write(projectId, agentId, (st) => st.openTab(projectId, agentId, facts, how), hostId),
    mark: (projectId, agentId, change) => write(projectId, agentId, (st) => st.mark(projectId, agentId, change), hostId),
    noteTurn: (projectId, agentId) => write(projectId, agentId, (st) => st.noteTurn(projectId, agentId), hostId),
    markClosed: (projectId, agentId) => write(projectId, agentId, (st) => st.markClosed(projectId, agentId), hostId),
    forget: (projectId, agentId) => write(projectId, agentId, (st) => st.forget(projectId, agentId), hostId),
  });

  return { open: () => void open(), heldSessions, moveTab, forgetOrphanTab, on: (hostId) => over(hostId), ...over() };
}
