import type Database from 'better-sqlite3';
import { LAUNCH_PROFILE_GENERATION, LAUNCH_PROFILE_KEY, type LaunchProfileBinding } from '@shared/agent/launchProfiles';
import { storeOver, validFacts, type ResumeFactsStore, type StoredFacts } from '../agent/resumeFacts';
import { BROKER_ID_RE } from '../agent/host/broker/profile';

type DB = Database.Database;

export interface NamedAgentWindow {
  agentId: string;
  projectId: string;
  hostId: string;
  binding: LaunchProfileBinding;
  facts: StoredFacts;
}

interface NamedWindowRow {
  agent_id: string;
  project_id: string;
  host_id: string;
  binding_json: string;
  facts_json: string;
}

const COLUMNS = 'agent_id, project_id, host_id, binding_json, facts_json';

function canonicalBinding(value: LaunchProfileBinding): LaunchProfileBinding {
  if (
    !value || typeof value.key !== 'string' || !LAUNCH_PROFILE_KEY.test(value.key) ||
    typeof value.generation !== 'string' || !LAUNCH_PROFILE_GENERATION.test(value.generation) ||
    typeof value.home !== 'string' || !value.home.startsWith('/') || /\p{Cc}/u.test(value.home) ||
    typeof value.identity !== 'string' || !/^[0-9a-f]+:[0-9a-f]+$/u.test(value.identity)
  ) {
    throw new Error('Invalid saved launch profile binding');
  }
  const { key, generation, home, identity } = value;
  return { key, generation, home, identity };
}

export function deleteNamedAgentWindowOn(db: DB, window: NamedAgentWindow): boolean {
  return db.prepare(
    `DELETE FROM agent_cockpit_named_agent_windows
      WHERE agent_id = ? AND project_id = ? AND host_id = ? AND binding_json = ?`,
  ).run(window.agentId, window.projectId, window.hostId, JSON.stringify(canonicalBinding(window.binding))).changes === 1;
}

function checkedFacts(value: StoredFacts): StoredFacts {
  const facts = validFacts(value);
  if (!facts || /\p{Cc}/u.test(facts.cwd) || facts.sessionId !== value.sessionId) {
    throw new Error('Invalid named agent window facts');
  }
  return facts;
}

function fromRow(row: NamedWindowRow): NamedAgentWindow {
  return {
    agentId: row.agent_id,
    projectId: row.project_id,
    hostId: row.host_id,
    binding: canonicalBinding(JSON.parse(row.binding_json) as LaunchProfileBinding),
    facts: checkedFacts(JSON.parse(row.facts_json) as StoredFacts),
  };
}

/** Named window records deliberately bypass both legacy resume files and the ordinary window table. */
export function insertNamedAgentWindowOn(db: DB, window: NamedAgentWindow): void {
  const { agentId, projectId, hostId, binding, facts } = window;
  if (!BROKER_ID_RE.test(agentId) || !projectId || !hostId || /\p{Cc}/u.test(projectId + hostId)) {
    throw new Error('Invalid named agent window address');
  }
  db.prepare(`INSERT INTO agent_cockpit_named_agent_windows (${COLUMNS}) VALUES (?, ?, ?, ?, ?)`).run(
    agentId, projectId, hostId, JSON.stringify(canonicalBinding(binding)), JSON.stringify(checkedFacts(facts)),
  );
}

export function readNamedAgentWindowOn(db: DB, agentId: string): NamedAgentWindow | null {
  const row = db.prepare<[string], NamedWindowRow>(
    `SELECT ${COLUMNS} FROM agent_cockpit_named_agent_windows WHERE agent_id = ?`,
  ).get(agentId);
  return row ? fromRow(row) : null;
}

export function listNamedAgentWindowsOn(db: DB, projectId: string, warn?: (message: string) => void): NamedAgentWindow[] {
  return namedRowsOn(db, projectId).flatMap((row) => {
    try {
      return [fromRow(row)];
    } catch (err) {
      if (!warn) throw err;
      warn(`Named agent window ${row.agent_id} could not be read`);
      return [];
    }
  });
}

/** Remembered sessions in the same home on this host, including tabs in other projects. */
export function heldNamedAgentSessionsOn(db: DB, window: NamedAgentWindow): Array<{ harness: string; sessionId: string; agentId: string }> {
  const { hostId, binding: { home, identity } } = window;
  const rows = db.prepare<[string, string, string], NamedWindowRow>(
    `SELECT ${COLUMNS} FROM agent_cockpit_named_agent_windows
      WHERE host_id = ? AND json_extract(binding_json, '$.home') = ? AND json_extract(binding_json, '$.identity') = ?`,
  ).all(hostId, home, identity);
  return rows.flatMap((row) => {
    const { agentId, facts } = fromRow(row);
    return facts.tab && !facts.closed && facts.sessionId ? [{ agentId, harness: facts.harness, sessionId: facts.sessionId }] : [];
  });
}

function namedRowsOn(db: DB, projectId: string): NamedWindowRow[] {
  return db.prepare<[string], NamedWindowRow>(
    `SELECT ${COLUMNS} FROM agent_cockpit_named_agent_windows WHERE project_id = ? ORDER BY rowid`,
  ).all(projectId);
}

/** The binding and host address are immutable. Stale callbacks cannot replace another window's facts. */
export function updateNamedAgentFactsOn(db: DB, expected: NamedAgentWindow, facts: StoredFacts): boolean {
  if (facts.harness !== expected.facts.harness) throw new Error('A named agent window cannot change harness');
  return db.prepare(
    `UPDATE agent_cockpit_named_agent_windows SET facts_json = ?
      WHERE agent_id = ? AND project_id = ? AND host_id = ? AND binding_json = ? AND facts_json = ?`,
  ).run(
    JSON.stringify(checkedFacts(facts)), expected.agentId, expected.projectId, expected.hostId,
    JSON.stringify(canonicalBinding(expected.binding)), JSON.stringify(checkedFacts(expected.facts)),
  ).changes === 1;
}

/** Dispatch named windows to SQLite before the ordinary store can mirror their facts to older builds. */
export function withNamedAgentWindows(
  db: () => DB, hostOf: (projectId: string) => string | undefined, ordinary: ResumeFactsStore,
  onChanged: (projectId: string) => void, warn?: (message: string) => void,
): ResumeFactsStore {
  const projectFacts = (projectId: string) => {
    const rows = namedRowsOn(db(), projectId);
    const facts = new Map<string, StoredFacts>();
    const hostId = rows.length > 0 ? hostOf(projectId) : undefined;
    for (const row of rows) {
      if (row.host_id !== hostId) continue;
      try {
        facts.set(row.agent_id, fromRow(row).facts);
      } catch {
        warn?.(`Named agent window ${row.agent_id} could not be read`);
      }
    }
    return { ids: new Set(rows.map(({ agent_id }) => agent_id)), facts };
  };
  const scoped = (projectId: string, agentId: string): ResumeFactsStore => {
    const database = db();
    const row = readNamedAgentWindowOn(database, agentId);
    if (!row) return ordinary;
    if (row.projectId !== projectId || row.hostId !== hostOf(projectId)) throw new Error('Named agent window is unavailable on this host');
    const facts = new Map([[agentId, row.facts]]);
    return storeOver(new Map([[projectId, facts]]), () => {
      // Retain the address after close so callbacks for a retired ID never reach the ordinary store.
      const next = facts.get(agentId) ?? { ...row.facts, closed: true as const, tab: undefined };
      if (!updateNamedAgentFactsOn(database, row, next)) throw new Error('Named agent window facts changed');
      const previous = row.facts;
      if (next.tab !== previous.tab || next.closed !== previous.closed || next.title !== previous.title || next.cwd !== previous.cwd) onChanged(projectId);
    });
  };
  return {
    get: (projectId, agentId) => scoped(projectId, agentId).get(projectId, agentId),
    entry: (projectId, agentId) => scoped(projectId, agentId).entry(projectId, agentId),
    tabs: (projectId) => {
      const { ids, facts } = projectFacts(projectId);
      return [...ordinary.tabs(projectId).filter(({ agentId }) => !ids.has(agentId)), ...storeOver(new Map([[projectId, facts]]), () => {}).tabs(projectId)];
    },
    agents: (projectId) => {
      const { ids, facts } = projectFacts(projectId);
      return [...ordinary.agents(projectId).filter((id) => !ids.has(id)), ...facts.keys()];
    },
    openTab: (projectId, agentId, facts, how) => scoped(projectId, agentId).openTab(projectId, agentId, facts, how),
    mark: (projectId, agentId, change) => scoped(projectId, agentId).mark(projectId, agentId, change),
    mayHavePane: (projectId, agentId) => scoped(projectId, agentId).mayHavePane(projectId, agentId),
    record: (projectId, agentId, facts) => scoped(projectId, agentId).record(projectId, agentId, facts),
    noteTurn: (projectId, agentId) => scoped(projectId, agentId).noteTurn(projectId, agentId),
    markClosed: (projectId, agentId) => scoped(projectId, agentId).markClosed(projectId, agentId),
    isClosed: (projectId, agentId) => scoped(projectId, agentId).isClosed(projectId, agentId),
    forget: (projectId, agentId) => scoped(projectId, agentId).forget(projectId, agentId),
  };
}
