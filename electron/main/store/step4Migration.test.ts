/**
 * Persisted data of projects and windows (docs/DESIGN.md "Projects and windows (persisted data)"): T14 (the
 * database half) and the adoption table, row by row, on synthetic profiles at three schema vintages
 * (0009, 0013, 0014) and three settings variants, through the REAL `getDb()` (backup + migrations) on
 * files in a temporary profile directory. Never a real profile.
 *
 * Two modes:
 * - Normal suite (no COMPAT_PHASE): hermetic. The fixture is built from the current migration list cut
 *   at each vintage (migrations are append-only and never edited, so that is the older list). The
 *   "older build" of the 2.2 table is simulated by the older migration list plus the project and note
 *   store code that every older build shares (the real older code runs under `npm run test:compat`).
 * - COMPAT_PHASE=migrate|reopen: driven by scripts/compat/previous-build.mjs, which builds the fixtures
 *   from older commits, runs each older build's OWN store, config and resume code on the migrated copy
 *   between the two phases, and passes its observations in. `reopen` asserts the same 2.2 rows against
 *   what the real older build did.
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData, getVersion: () => '0.0.0-step4-test' },
}));

import { locationKey } from '@shared/hostProject/keys';
import { normalizeSettings } from '@shared/settings';
import type { HarnessId } from '@shared/agent/types';
import { migrations, STEP4_MIGRATIONS, type Migration } from './migrations';
import { closeDb, getDb, runMigrations } from './sqlite';
import {
  addProjectOn,
  getProjectOn,
  listProjectsOn,
  reorderProjectsOn,
  setActiveProjectIdOn,
  setProjectRunCommandOn,
  updateProjectOn,
  type CockpitProject,
} from './projects';
import { createNoteOn, deleteNoteOn, getNoteOn, listNotesOn, updateNoteOn } from './notes';
import { listHostRecordsOn } from './hosts';
import { getWindowOn, insertWindowOn, orphanWindowsOn } from './windows';
import {
  createHomelessProjectOn,
  defaultPanelLocation,
  effectivePanelLocation,
  getProjectMetaOn,
  listHomelessProjectsOn,
  setActiveWindowOn,
  setPanelLocationOn,
} from './projectMeta';
import { getNoteLocationOn, listNotesAtLocationOn, setNoteLocationOn, sweepOrphanNoteLocationsOn } from './noteLocations';
import { computeProjectsShadowOn, diffProjectsShadow, readProjectsShadowOn, writeProjectsShadowOn } from './compat';
import { MODEL_META_KEYS, getModelMetaOn, setModelMetaOn } from './modelMeta';
import { readLaunchProfilesOn, readProjectLaunchProfileOn, writeLaunchProfilesOn, writeProjectLaunchProfileOn } from './launchProfiles';
import { insertNamedAgentWindowOn, readNamedAgentWindowOn } from './namedAgentWindows';
import {
  addPromptOn,
  composerKeySetOn,
  listPromptsOn,
  pruneOrphanPromptHistoryOn,
  rememberSentMessagesOn,
  setComposerKeySetOn,
  setRememberSentMessagesOn,
} from './promptHistory';
import { adoptPanelLocations } from '../locations/panelLocations';
import { shownLocationOf } from '@shared/hostProject/panelLocation';
import { BACKUP_MANIFEST } from './backup';
import { consentedRoot, LOCAL_SCOPE, type ConsentScope } from '../agent/consent';
import { agentWindowFacts } from '../agent/agentWindowFacts';
import { typedAddress } from '../agent/agentHome';
import { WindowRegistry } from '../agent/windowRegistry';
import { fileResumeFacts } from '../agent/resumeFacts';
import { planRestore } from '../agent/restore';
import { ASK_PERMISSIONS, convertOldPermissionDefaults } from '@shared/agent/permissions';
import { ConfigStore } from '../config';
import { autoDefaultMarkerOn, migrateAgentPermissionDefaults } from '../agent/permissionDefaultsMigration';
import { createPermissionDefaultsNotice } from '../agent/permissionDefaultsNotice';
import { SESSION_RECORD_LIMIT, filePermissionRecord, sessionRecordKey } from '../agent/permissionRecord';
import { fileEffortRecord } from '../agent/effortRecord';
import { fileAgyChoices } from '../agent/host/agy/choices';
import {
  CONFIG_VARIANTS,
  FIXTURE_FILES,
  VINTAGES,
  migrationsAt,
  writeStep4Fixture,
  type ConfigVariant,
  type FixtureManifest,
  type FixtureProject,
  type Vintage,
} from './testing/step4Fixture';

type DB = Database.Database;

const PHASE = process.env.COMPAT_PHASE;
const COMPAT_WORK = process.env.COMPAT_WORK ?? '';
const PROFILE = 'Agent Cockpit'; // the packaged profile's name: a path with a space
const OLDER: Migration[] = migrations.filter((m) => !(STEP4_MIGRATIONS as readonly string[]).includes(m.version));
const NEW_TABLES = [
  'agent_cockpit_windows',
  'agent_cockpit_project_meta',
  'agent_cockpit_note_locations',
  'agent_cockpit_model_meta',
  'agent_cockpit_host_addresses', // 0019 (package H5): create-only, checked with the step-4 rules
  'agent_cockpit_recent_folders', // 0020: the folders last used per host, create-only
  'agent_cockpit_terminal_folders', // 0021: the folder of each terminal on its project folder's host, create-only
  'agent_cockpit_prompt_history', // 0022: sent messages of the agent message box, per project, create-only
  'agent_cockpit_named_agent_windows',
];

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

// ---- helpers -----------------------------------------------------------------------------------------

const sha = (file: string): string | null =>
  existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;

const fileShas = (dir: string): Record<string, string | null> =>
  Object.fromEntries(FIXTURE_FILES.map((f) => [f, sha(join(dir, f))]));

/** name -> CREATE sql of every schema object (autoindexes have null sql). */
function objects(db: DB): Record<string, string | null> {
  const rows = db
    .prepare<[], { type: string; name: string; sql: string | null }>(
      `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all();
  return Object.fromEntries(rows.map((r) => [`${r.type}:${r.name}`, r.sql]));
}

/** Every row of every table, ordered by all columns; `migrations.applied_at` dropped (a clock value). */
function dump(db: DB): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db
    .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((r) => r.name);
  for (const t of tables) {
    const cols = (db.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((c) => !(t === 'migrations' && c === 'applied_at'));
    out[t] = db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(',')} FROM "${t}" ORDER BY ${cols.map((_, i) => i + 1).join(',')}`).all();
  }
  return out;
}

function withDb<T>(file: string, fn: (db: DB) => T, list?: readonly Migration[]): T {
  const db = new Database(file, { fileMustExist: true });
  try {
    if (list) {
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      runMigrations(db, list);
    }
    return fn(db);
  } finally {
    db.close();
  }
}

/** The new build starts on `dir`: the real getDb (backup, migrations), then `work`, then it quits. */
function startNewBuild<T>(dir: string, work?: (db: DB) => T): T | undefined {
  closeDb();
  electronState.userData = dir;
  try {
    const db = getDb();
    return work?.(db);
  } finally {
    closeDb();
  }
}

function copyProfile(src: string, dst: string): void {
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

const homeRoot = (p: { connection: CockpitProject['connection'] | FixtureProject['connection'] }): string =>
  p.connection.kind === 'local' ? p.connection.rootPath : p.connection.remotePath;

/** A stand-in host id per typed address (host records are derived through ~/.ssh/config at run time). */
const hostIdOf = (p: { connection: CockpitProject['connection'] }): string =>
  p.connection.kind === 'local' ? 'local' : `h:${p.connection.user}@${p.connection.host}:${p.connection.port}`;

const homeLocation = (db: DB) => (projectId: string): string | null => {
  const p = getProjectOn(db, projectId);
  return p ? locationKey(hostIdOf(p), homeRoot(p)) : null;
};

/** The approval of `entry` still starts its harness in the project's home, through the real consent check. */
async function consentStillAccepts(dir: string, approved: FixtureManifest['approved'], projects: CockpitProject[]): Promise<void> {
  const settings = normalizeSettings(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')));
  const store = { load: () => settings, save: () => settings };
  for (const a of approved) {
    const p = projects.find((x) => x.id === a.projectId)!;
    const scope: ConsentScope =
      p.connection.kind === 'local'
        ? LOCAL_SCOPE
        : { prefix: `remote:${p.connection.user}@${p.connection.host}:${p.connection.port}:`, resolve: async (d) => d };
    await expect(consentedRoot(store, a.harness as HarnessId, homeRoot(p), scope)).resolves.toBe(homeRoot(p));
  }
}

// ---- the new build uses its tables (what an older build must leave alone) ------------------------------

const BOX = { user: 'u', host: 'box', port: 22 };
const BUILD = { user: 'dev', host: 'build', port: 2222 };

/** Note ids of the fixture (inserted in this order into an AUTOINCREMENT table). */
const NOTE = { project: 1, worktree: 2, line: 3, hunk: 4, block: 5, bead: 6, removedProject: 7 } as const;
const NAMED_AGENT = { agentId: 'agent-named', projectId: 'p-local-1', hostId: 'local' } as const;

function useNewTables(db: DB, manifest: FixtureManifest): void {
  const local1 = manifest.projects.find((p) => p.id === 'p-local-1')!;
  insertWindowOn(db, { id: 'agent-a3', projectId: 'p-remote-1', kind: 'agent', hostId: 'h-box', conn: BOX, directory: '/srv/app', harness: 'codex', title: 'Codex' });
  insertWindowOn(db, { id: 'term-1', projectId: 'p-local-1', kind: 'terminal', hostId: 'local', directory: homeRoot(local1), backendRef: 'term-1' });
  // Off-home: a window of a local project on another host.
  insertWindowOn(db, { id: 'agent-off', projectId: 'p-local-1', kind: 'agent', hostId: 'h-build', conn: BUILD, directory: '/home/dev/scratch', harness: 'claude' });
  insertWindowOn(db, { id: 'agent-tools', projectId: 'p-remote-4', kind: 'agent', hostId: 'h-box-b', conn: { ...BOX, identityPath: '/keys/id_b' }, directory: '/srv/tools', harness: 'pi' });
  setPanelLocationOn(db, 'p-remote-1', { mode: 'pinned-home' });
  setPanelLocationOn(db, 'p-local-2', { mode: 'pinned', hostId: 'h-build', root: '/home/dev/svc' });
  setPanelLocationOn(db, 'p-remote-4', { mode: 'follow' });
  setActiveWindowOn(db, 'p-remote-1', 'agent-a3');
  createHomelessProjectOn(db, 'Empty project');
  setNoteLocationOn(db, NOTE.line, locationKey('h-build', '/home/dev/scratch'));
  setNoteLocationOn(db, NOTE.hunk, locationKey('h-box', '/srv/app'));
  // Sent-message history (0022) of a project that stays and of the one the older build removes, and "Remember sent
  // messages" turned off and the System key set (model_meta): an older build's settings save cannot undo either.
  for (const { projectId, texts } of PROMPTS) for (const text of texts) addPromptOn(db, projectId, text);
  setRememberSentMessagesOn(db, false);
  setComposerKeySetOn(db, 'system');
  const { profiles: [profile] } = writeLaunchProfilesOn(db, {
    profiles: [{ key: 'CONTENT', label: 'Content' }],
    defaultKey: 'CONTENT',
  });
  writeProjectLaunchProfileOn(db, NAMED_AGENT.projectId, profile!.key);
  insertNamedAgentWindowOn(db, {
    ...NAMED_AGENT,
    binding: { key: profile!.key, generation: profile!.generation, home: '/fixture/profiles/CONTENT', identity: '1:2' },
    facts: { harness: 'codex', cwd: homeRoot(local1), sessionId: 'thr-named-001', tab: true },
  });
  writeProjectsShadowOn(db);
}

/** The sent messages the new build keeps before an older build runs (`p-remote-4` is the project it removes). */
const PROMPTS = [
  { projectId: 'p-local-1', texts: ['first message', 'second message'] },
  { projectId: 'p-remote-4', texts: ['of a project an older build removes'] },
] as const;

// ---- the agent tab memory (T14 and T15 for agent tabs) ------------------------------------------------

/** The new build's agent tab memory on `dir`, as `agent/index.ts` wires it (stand-in host ids, see `hostIdOf`). */
function agentMemory(dir: string, db: DB, profile: string) {
  const projects = new Map(listProjectsOn(db).map((p) => [p.id, p]));
  return agentWindowFacts({
    path: () => join(dir, 'agent-windows.json'),
    legacyPath: () => join(dir, 'agent-pane-resume.json'),
    profileHash: () => profile,
    homeOf: (id) => {
      const p = projects.get(id);
      if (!p) return null;
      return { hostId: hostIdOf(p), conn: p.connection.kind === 'local' ? null : typedAddress(p.connection) };
    },
    // The one host a project of the fixture is present on besides its folder's (see `AWAY`).
    presenceOf: (projectId, hostId) => (projects.has(projectId) && hostId === AWAY.hostId ? { hostId, conn: BUILD } : null),
    windows: new WindowRegistry({ db: () => db, warn: () => undefined }),
    mirrorMark: {
      get: () => getModelMetaOn(db, MODEL_META_KEYS.agentResumeMirror),
      set: (h) => setModelMetaOn(db, MODEL_META_KEYS.agentResumeMirror, h),
    },
    warn: () => undefined,
  });
}

/** The tabs per listed project of this profile's section of the old file, as a version-1 reader takes them. */
function oldFileTabs(dir: string, profile: string, projects: readonly string[]): Record<string, string[]> {
  const raw = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')) as { profiles: Record<string, Record<string, Record<string, { tab?: boolean; closed?: boolean }>>> };
  const section = raw.profiles[profile] ?? {};
  return Object.fromEntries(
    projects.map((id) => [id, Object.entries(section[id] ?? {}).filter(([, f]) => f.tab === true && f.closed !== true).map(([a]) => a).sort()]),
  );
}

/**
 * The new build's first use of the agent memory: it imports the old file (left byte-identical), every remembered
 * tab of a listed project gets a window record on its home host, and it lists the same tabs as the old file holds.
 */
function importAgentMemory(dir: string, db: DB, manifest: FixtureManifest): void {
  const resumeSha = sha(join(dir, 'agent-pane-resume.json'));
  const memory = agentMemory(dir, db, manifest.profileA);
  memory.open();
  expect(sha(join(dir, 'agent-pane-resume.json'))).toBe(resumeSha);
  const listed = listProjectsOn(db).map((p) => p.id);
  const expected = oldFileTabs(dir, manifest.profileA, listed);
  for (const id of listed) {
    expect(memory.tabs(id).map((t) => t.agentId).sort(), id).toEqual(expected[id]);
    for (const agentId of expected[id]!) expect(getWindowOn(db, agentId), agentId).toMatchObject({ projectId: id, kind: 'agent' });
  }
  expect(Object.values(expected).flat().length).toBeGreaterThan(0);
}

/**
 * Two tabs the new build opens before an older build runs, each still missing what makes it resumable: a Claude
 * session no turn was seen in, and a Codex tab with no thread id yet. The older build then learns those facts
 * (`OLD_AGENT_FACTS`), and the new build must keep them (or its restore would forget both tabs).
 */
const FRESH = { projectId: 'p-local-1', claude: 'agent-n1', codex: 'agent-n2', claudeSession: 'sess-n001-aaaa', codexThread: 'thr-0000n2x' } as const;

function openFreshTabs(dir: string, db: DB, manifest: FixtureManifest): void {
  const memory = agentMemory(dir, db, manifest.profileA);
  const root = homeRoot(manifest.projects.find((p) => p.id === FRESH.projectId)!);
  memory.openTab(FRESH.projectId, FRESH.claude, { harness: 'claude', cwd: root, sessionId: FRESH.claudeSession, title: 'Fresh Claude' });
  memory.openTab(FRESH.projectId, FRESH.codex, { harness: 'codex', cwd: root, sessionId: null, title: 'Fresh Codex' });
  // Mirrored for the older build.
  const section = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')).profiles[manifest.profileA][FRESH.projectId];
  expect(Object.keys(section)).toEqual(expect.arrayContaining([FRESH.claude, FRESH.codex]));
  // A tab the new build MOVED to another project on the same host (its record, then its tab memory, as
  // `windows:move` does). The older builds' file keeps it under its origin; the target's section never lists it.
  memory.openTab(MOVED.from, MOVED.agentId, { harness: 'codex', cwd: root, sessionId: 'thr-0000mv01', title: 'Moved' });
  new WindowRegistry({ db: () => db, warn: () => undefined }).move(MOVED.agentId, MOVED.to);
  expect(memory.moveTab(MOVED.from, MOVED.to, MOVED.agentId, 'local')).toBe(true);
  const old = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')).profiles[manifest.profileA];
  expect(old[MOVED.from][MOVED.agentId]).toMatchObject({ tab: true, sessionId: 'thr-0000mv01' });
  expect(old[MOVED.to]?.[MOVED.agentId]).toBeUndefined();
}

/** A tab moved between two local projects before the older build runs. */
const MOVED = { agentId: 'agent-mv', from: 'p-local-1', to: 'p-local-2' } as const;

/**
 * An agent the new build started for a LOCAL project on another host (docs/ARCHITECTURE.md "Agents on Any Host"),
 * before an older build runs. Its window record is on that host and its entry is under that host in the version-2
 * file; the older builds' file never holds it, so no older build lists, restores or starts it. Must match the
 * constants of the same name in scripts/compat/oldBuild.compat.ts.
 */
const AWAY = { projectId: 'p-local-1', agentId: 'agent-x1', hostId: 'h-build', cwd: '/home/dev/away', sessionId: 'thr-0000x1aa', title: 'Away Codex' } as const;

/**
 * A native grok tab the new build opened on its project folder's host before an older build runs: a window record
 * with harness `grok`, its entry in the version-2 file and in the older builds' file, a `{ grokLevel }` permission
 * record and its model pick by grok session id (`grok-session-choices.json`). An older build that does not know grok
 * lists it under no project, starts nothing for it and deletes none of it; the new build then still has the tab.
 * Must match the constant of the same name in scripts/compat/oldBuild.compat.ts.
 */
const GROK = { projectId: 'p-local-1', agentId: 'agent-g1', sessionId: '5f0c1e2a-0000-4000-8000-00000000a001', title: 'Fresh Grok', model: 'grok-compat-model' } as const;
const GROK_CHOICES_FILE = 'grok-session-choices.json';
const grokChoicesIn = (dir: string) => fileAgyChoices(() => join(dir, GROK_CHOICES_FILE));
const agentLevels = (dir: string) => filePermissionRecord(() => join(dir, 'agent-permissions.json'));

function openGrokTab(dir: string, db: DB, manifest: FixtureManifest): void {
  const memory = agentMemory(dir, db, manifest.profileA);
  const root = homeRoot(manifest.projects.find((p) => p.id === GROK.projectId)!);
  memory.openTab(GROK.projectId, GROK.agentId, { harness: 'grok', cwd: root, sessionId: GROK.sessionId, title: GROK.title });
  expect(getWindowOn(db, GROK.agentId)).toMatchObject({ projectId: GROK.projectId, kind: 'agent', hostId: 'local', harness: 'grok' });
  // On its project folder's host, so mirrored for the older builds like any other tab there.
  expect(oldFileSectionsWith(dir, GROK.agentId)).toEqual([`${manifest.profileA}/${GROK.projectId}`]);
  agentLevels(dir).set(GROK.agentId, { grokLevel: 'ask' });
  grokChoicesIn(dir).set(GROK.sessionId, { model: GROK.model });
  expect(existsSync(join(dir, GROK_CHOICES_FILE))).toBe(true);
}

/** Every project section, of every profile, of the older builds' file that holds an entry of `agentId`. */
function oldFileSectionsWith(dir: string, agentId: string): string[] {
  const raw = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')) as { profiles?: Record<string, Record<string, Record<string, unknown>>> };
  const out: string[] = [];
  for (const [profile, section] of Object.entries(raw.profiles ?? {})) {
    for (const [projectId, agents] of Object.entries(section ?? {})) if (agents && agentId in agents) out.push(`${profile}/${projectId}`);
  }
  return out;
}

/** The entry of `AWAY` in the version-2 file, as written (null when it is not under its host). */
function awayEntryInFile(dir: string, profile: string): Record<string, unknown> | null {
  const raw = JSON.parse(readFileSync(join(dir, 'agent-windows.json'), 'utf8')) as { profiles: Record<string, Record<string, Record<string, Record<string, unknown>>>> };
  return raw.profiles[profile]?.[AWAY.hostId]?.[AWAY.agentId] ?? null;
}

function openAwayTab(dir: string, db: DB, manifest: FixtureManifest): void {
  const memory = agentMemory(dir, db, manifest.profileA);
  const resumeSha = sha(join(dir, 'agent-pane-resume.json'));
  memory.on(AWAY.hostId).openTab(AWAY.projectId, AWAY.agentId, { harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, title: AWAY.title });
  // Its record is on that host, with that host's address; its entry is under that host in the version-2 file.
  expect(getWindowOn(db, AWAY.agentId)).toMatchObject({ projectId: AWAY.projectId, kind: 'agent', hostId: AWAY.hostId, conn: BUILD, directory: AWAY.cwd, harness: 'codex' });
  expect(awayEntryInFile(dir, manifest.profileA)).toMatchObject({ projectId: AWAY.projectId, harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, tab: true });
  expect(memory.on(AWAY.hostId).tabs(AWAY.projectId).map((t) => t.agentId)).toEqual([AWAY.agentId]);
  // Never mirrored: the older builds' file is byte for byte what it was, and the project's own-host listing lacks it.
  expect(sha(join(dir, 'agent-pane-resume.json'))).toBe(resumeSha);
  expect(oldFileSectionsWith(dir, AWAY.agentId)).toEqual([]);
  expect(memory.tabs(AWAY.projectId).map((t) => t.agentId)).not.toContain(AWAY.agentId);
}

// ---- the older build's operations (2.2), as scripts/compat/oldBuild.compat.ts performs them -------------

const OLD_OPS = {
  renamed: { id: 'p-remote-3', label: 'api-renamed' },
  connectionEdited: { id: 'p-remote-1', connection: { kind: 'remote' as const, host: 'box2', user: 'u', port: 22, remotePath: '/srv/app' } },
  runCommand: { id: 'p-local-2', command: 'echo hi' },
  order: ['p-remote-1', 'p-local-1', 'p-local-2', 'p-local-3', 'p-remote-2', 'p-remote-3', 'p-remote-5', 'p-remote-6', 'p-remote-4'],
  removed: 'p-remote-4',
  active: 'p-local-1',
  noteEdited: NOTE.project,
  noteDeleted: NOTE.hunk,
} as const;

/** What an older build did, as its observation file reports it (the hermetic run fills the same shape). */
interface OldBuildReport {
  tag?: string;
  /** The fact updates the older build made on the new build's fresh tabs (absent: none at that commit). */
  agentFacts?: string[];
  /** The older build's tab listing per project after its own open (absent before tab memory, or simulated). */
  resume?: { tabs?: Record<string, string[]> | null } | string;
  listed: string[];
  added: string | null;
  done: string[];
  noteCreated: number | null;
  /** Whether this build's own migrations include sent-message history and its project deletion supports it. */
  knowsPromptHistory?: boolean;
  /**
   * How the older build showed the fixture's panel pin on another host (p-local-2): what its own store code read and
   * what its own `shownLocationOf` answered. A string when that build has no panel locations; absent when simulated.
   */
  panelPin?:
    | { stored: unknown; home: { hostId: string; root: string }; shown: unknown; shownWithWindowThere: unknown }
    | string;
  /**
   * What an older build that READS the version-2 tab memory did with the agent on another host (`AWAY`), through its
   * own store over a copy of the profile (`<run>/v<vintage>/v2-reader`); absent for a build without that store.
   */
  v2Reader?: V2ReaderReport;
  /** Whether that build knows `grok` as a harness id (absent when simulated). */
  grok?: { knows: boolean };
}

interface V2ReaderReport {
  /** Its tab listing per listed project (what its restore pass would start). */
  tabs: Record<string, string[]>;
  /** Its own read of the away agent through the project (what its Restart would start from). */
  awayGet: unknown;
  /** The away entry in the version-2 file after that build rewrote the file. */
  entry: Record<string, unknown> | null;
  /** The sections of the older builds' file holding the away agent after that build mirrored the project. */
  inOldFile: string[];
  /** The away agent's window record (the raw row) after that build's open and write. */
  record: Record<string, unknown> | null;
  /** That build really rewrote the version-2 file (a tab it opened for the same project is in it). */
  wrote: boolean;
  /**
   * The native grok tab (`GROK`) through that build's own store: whether it lists it, its entry in the version-2 file
   * after that build rewrote the file, its window record, and what that build's `agentWindowInfo` hands its renderer.
   */
  grok?: { knows: boolean; listed: boolean; entry: Record<string, unknown> | null; record: Record<string, unknown> | null; info: { harness?: unknown } | null };
}

/** The fixture's panel pin on a host other than its project folder's (`useNewTables`). */
const FAR_PIN = { projectId: 'p-local-2', setting: { mode: 'pinned', hostId: 'h-build', root: '/home/dev/svc' } } as const;

/** The older build's operations through the store code older builds share (the hermetic stand-in). */
function simulateOlderBuild(file: string, profile: string): OldBuildReport {
  const resume = fileResumeFacts(() => join(dirname(file), 'agent-pane-resume.json'), () => profile);
  const cwd = resume.get(FRESH.projectId, FRESH.codex)!.cwd;
  resume.noteTurn(FRESH.projectId, FRESH.claude);
  resume.record(FRESH.projectId, FRESH.codex, { harness: 'codex', cwd, sessionId: FRESH.codexThread });
  const report = withDb(
    file,
    (db) => {
      const listed = listProjectsOn(db).map((p) => p.id);
      const added = addProjectOn(db, { label: 'added-by-old', connection: { kind: 'local', rootPath: '/work/new' } });
      updateProjectOn(db, OLD_OPS.renamed.id, { label: OLD_OPS.renamed.label });
      updateProjectOn(db, OLD_OPS.connectionEdited.id, { connection: OLD_OPS.connectionEdited.connection });
      setProjectRunCommandOn(db, OLD_OPS.runCommand.id, OLD_OPS.runCommand.command);
      reorderProjectsOn(db, [...OLD_OPS.order, added.id]);
      // An older build's removal: its row only (this build's removeProjectOn also deletes the sent-message history,
      // which no older build knows of).
      db.prepare('DELETE FROM agent_cockpit_projects WHERE id = ?').run(OLD_OPS.removed);
      setActiveProjectIdOn(db, OLD_OPS.active);
      const created = createNoteOn(db, { projectId: 'p-local-1', targetKind: 'file', targetId: 'b.ts', body: 'by old' });
      updateNoteOn(db, OLD_OPS.noteEdited, 'edited by old');
      deleteNoteOn(db, OLD_OPS.noteDeleted);
      return {
        listed,
        added: added.id,
        done: ['renamed', 'connectionEdited', 'runCommand', 'reordered', 'removed', 'notes'],
        noteCreated: created.id,
      };
    },
    OLDER,
  );
  return { ...report, agentFacts: ['noteTurn', 'record'] };
}

interface Before {
  newTables: Record<string, unknown[]>;
  projects: CockpitProject[];
  homeless: string[];
  files: Record<string, string | null>;
  /** The new build's record of what each harness session ran with, as it left the file. */
  sessionLevels: string | null;
  /** The new build's record of each agent id's effort, as it left the file. */
  efforts: string | null;
  /** The new build's record of each grok session's model pick, as it left the file. */
  grokChoices: string | null;
}

/**
 * The level a conversation ran with, kept by harness session (docs/DESIGN.md "Agent permission defaults (persisted
 * data)"): a file only this build writes. An older build must leave it byte for byte, and this build reads it back.
 */
const SESSION_LEVELS_FILE = 'agent-session-permissions.json';
const SESSION_LEVELS = [
  { key: sessionRecordKey('local', 'claude', '5f0c1e2a-0000-4000-8000-0000000000c1'), level: { permissionMode: 'plan' } },
  { key: sessionRecordKey('local', 'codex', 'thread-compat-1'), level: { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' } },
] as const;
const sessionLevels = (dir: string) => filePermissionRecord(() => join(dir, SESSION_LEVELS_FILE), { limit: SESSION_RECORD_LIMIT });

function keepSessionLevels(dir: string): void {
  const record = sessionLevels(dir);
  for (const { key, level } of SESSION_LEVELS) record.set(key, level);
  expect(existsSync(join(dir, SESSION_LEVELS_FILE))).toBe(true);
  const efforts = effortRecord(dir);
  for (const { agentId, effort } of EFFORTS) efforts.set(agentId, effort);
  expect(existsSync(join(dir, EFFORTS_FILE))).toBe(true);
}

/**
 * The effort each Claude or Codex agent id took (docs/DESIGN.md "Agent effort record (persisted data)"): a file only
 * this build writes. An older build must leave it byte for byte, and this build reads it back.
 */
const EFFORTS_FILE = 'agent-efforts.json';
const EFFORTS = [
  { agentId: '5f0c1e2a-0000-4000-8000-0000000000e1', effort: 'medium' },
  { agentId: '5f0c1e2a-0000-4000-8000-0000000000e2', effort: 'high' },
] as const;
const effortRecord = (dir: string) => fileEffortRecord(() => join(dir, EFFORTS_FILE));

function snapshotBefore(dir: string): Before {
  return withDb(join(dir, 'store.db'), (db) => {
    const all = dump(db);
    return {
      newTables: Object.fromEntries(NEW_TABLES.map((t) => [t, all[t]!])),
      projects: listProjectsOn(db),
      homeless: listHomelessProjectsOn(db).map((m) => m.projectId),
      files: fileShas(dir),
      sessionLevels: sha(join(dir, SESSION_LEVELS_FILE)),
      efforts: sha(join(dir, EFFORTS_FILE)),
      grokChoices: sha(join(dir, GROK_CHOICES_FILE)),
    };
  });
}

/** Plan section 2.2, row by row: what the new build sees at its next start after an older build ran. */
function assertAfterOlderBuild(dir: string, before: Before, old: OldBuildReport, variant: ConfigVariant, profile: string): void {
  // "Lists projects": every homed project, never the homeless one.
  expect(old.listed).toEqual(before.projects.map((p) => p.id));
  for (const h of before.homeless) expect(old.listed).not.toContain(h);

  // The record by harness session: an older build neither reads nor writes it, and this build reads it back.
  expect(before.sessionLevels).not.toBeNull();
  expect(sha(join(dir, SESSION_LEVELS_FILE))).toBe(before.sessionLevels);
  for (const { key, level } of SESSION_LEVELS) expect(sessionLevels(dir).inspect(key)).toEqual({ state: 'valid', permissions: level });
  // The effort record by agent id: the same.
  expect(before.efforts).not.toBeNull();
  expect(sha(join(dir, EFFORTS_FILE))).toBe(before.efforts);
  for (const { agentId, effort } of EFFORTS) expect(effortRecord(dir).get(agentId)).toBe(effort);
  // The native grok tab's own files: the model pick by session id is a file only this build writes (byte for byte),
  // and its permission record still reads as grok's Ask.
  expect(before.grokChoices).not.toBeNull();
  expect(sha(join(dir, GROK_CHOICES_FILE))).toBe(before.grokChoices);
  expect(grokChoicesIn(dir).get(GROK.sessionId)).toMatchObject({ model: GROK.model });
  expect(agentLevels(dir).inspect(GROK.agentId)).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });

  const backupsBefore = existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).sort() : [];
  startNewBuild(dir, (db) => {
    // Nothing re-applied, no second backup.
    expect(readdirSync(join(dir, 'backups')).sort()).toEqual(backupsBefore);
    const all = dump(db);
    const projects = listProjectsOn(db);
    const byId = new Map(projects.map((p) => [p.id, p]));

    // Unknown tables survive unchanged. Builds with prompt history also clean it up when they delete a project.
    for (const table of NEW_TABLES) {
      const rows = before.newTables[table]!;
      const expected = table === 'agent_cockpit_prompt_history' && old.knowsPromptHistory && old.done.includes('removed')
        ? rows.filter((row) => (row as { project_id: string }).project_id !== OLD_OPS.removed)
        : rows;
      expect(all[table], table).toEqual(expected);
    }
    const registry = readLaunchProfilesOn(db);
    expect(registry.defaultKey).toBe('CONTENT');
    expect(readProjectLaunchProfileOn(db, NAMED_AGENT.projectId)).toBe('CONTENT');
    expect(readNamedAgentWindowOn(db, NAMED_AGENT.agentId)).toMatchObject({
      ...NAMED_AGENT,
      binding: { key: 'CONTENT', generation: registry.profiles[0]!.generation, home: '/fixture/profiles/CONTENT', identity: '1:2' },
      facts: { harness: 'codex', sessionId: 'thr-named-001', tab: true },
    });
    // Remembering stays off, and the history is there; the rows of a project the older build removed leave at the
    // new build's first read (the orphan prune), every other project's stay.
    expect(rememberSentMessagesOn(db)).toBe(false);
    expect(composerKeySetOn(db)).toBe('system');
    expect(listPromptsOn(db, 'p-local-1')).toEqual([...PROMPTS[0].texts].reverse());
    pruneOrphanPromptHistoryOn(db);
    expect(listPromptsOn(db, 'p-local-1')).toEqual([...PROMPTS[0].texts].reverse());
    expect(listPromptsOn(db, OLD_OPS.removed)).toEqual(old.done.includes('removed') ? [] : [...PROMPTS[1].texts]);
    expect(listHomelessProjectsOn(db).map((m) => m.projectId)).toEqual(before.homeless);

    // "Renames, reorders, sets a run command": the shared columns read back, no import, no conflict.
    if (old.done.includes('renamed')) expect(byId.get(OLD_OPS.renamed.id)!.label).toBe(OLD_OPS.renamed.label);
    if (old.done.includes('runCommand')) expect(byId.get(OLD_OPS.runCommand.id)!.runCommand).toBe(OLD_OPS.runCommand.command);
    if (old.done.includes('reordered')) {
      expect(projects.map((p) => p.id)).toEqual([...OLD_OPS.order.filter((id) => id !== OLD_OPS.removed), old.added]);
    }

    // "Edits a connection": the home changes; pinned-home follows it (symbolic); the window keeps its own
    // address and directory; an explicit pin is kept.
    if (old.done.includes('connectionEdited')) {
      expect(byId.get(OLD_OPS.connectionEdited.id)!.connection).toEqual(OLD_OPS.connectionEdited.connection);
      expect(effectivePanelLocation(getProjectMetaOn(db, OLD_OPS.connectionEdited.id), variant.followTerminalCwd)).toEqual({ mode: 'pinned-home' });
      expect(getWindowOn(db, 'agent-a3')).toMatchObject({ conn: BOX, directory: '/srv/app', projectId: 'p-remote-1' });
      expect(getProjectMetaOn(db, 'p-local-2')!.panelLocation).toEqual({ mode: 'pinned', hostId: 'h-build', root: '/home/dev/svc' });
    }

    // Builds preserve the stored pin. The immediate predecessor already shows the off-host location.
    {
      const stored = getProjectMetaOn(db, FAR_PIN.projectId)!.panelLocation;
      expect(stored).toEqual(FAR_PIN.setting);
      const spec = byId.get(FAR_PIN.projectId)!.connection;
      const home = { hostId: 'local', root: spec.kind === 'local' ? spec.rootPath : spec.remotePath };
      const pinned = { hostId: FAR_PIN.setting.hostId, root: FAR_PIN.setting.root };
      expect(shownLocationOf(stored, home, null)).toEqual(pinned);
      if (typeof old.panelPin === 'object') {
        expect(old.panelPin.stored).toEqual(FAR_PIN.setting);
        expect(old.panelPin.home).toEqual(home);
        const olderLocation = old.tag?.startsWith('048104b') ? pinned : home;
        expect(old.panelPin.shown).toEqual(olderLocation);
        expect(old.panelPin.shownWithWindowThere).toEqual(olderLocation);
      }
    }

    // "Adds a project": a new row the new build lists; no meta row, so the default panel location.
    expect(old.added).not.toBeNull();
    expect(byId.has(old.added!)).toBe(true);
    expect(getProjectMetaOn(db, old.added!)).toBeNull();
    expect(effectivePanelLocation(null, variant.followTerminalCwd)).toEqual(defaultPanelLocation(variant.followTerminalCwd));

    // "Removes a project": gone from the list; its windows and meta row are kept and reported as orphans.
    if (old.done.includes('removed')) {
      expect(byId.has(OLD_OPS.removed)).toBe(false);
      expect(getWindowOn(db, 'agent-tools')).toMatchObject({ projectId: OLD_OPS.removed });
      expect(getProjectMetaOn(db, OLD_OPS.removed)!.panelLocation).toEqual({ mode: 'follow' });
      expect(orphanWindowsOn(db)).toEqual([{ id: 'agent-tools', projectId: OLD_OPS.removed }]);
    }

    // The compatibility shadow tells the new build what changed.
    const diff = diffProjectsShadow(readProjectsShadowOn(db), computeProjectsShadowOn(db));
    expect(diff.baseline).toBe(true);
    expect(diff.added).toEqual([old.added]);
    if (old.done.includes('removed')) expect(diff.removed).toEqual([OLD_OPS.removed]);
    if (old.done.includes('connectionEdited')) {
      expect(diff.connectionChanged).toEqual([
        {
          id: OLD_OPS.connectionEdited.id,
          before: JSON.stringify(before.projects.find((p) => p.id === OLD_OPS.connectionEdited.id)!.connection),
          after: JSON.stringify(OLD_OPS.connectionEdited.connection),
        },
      ]);
    }

    // "Adds, edits, deletes notes": the notes table as that build left it; the deleted note's side row is
    // an orphan no read sees, swept lazily; a new note never takes its location.
    if (old.done.includes('notes')) {
      expect(getNoteOn(db, OLD_OPS.noteEdited)!.body).toBe('edited by old');
      expect(getNoteOn(db, OLD_OPS.noteDeleted)).toBeNull();
      expect(listNotesAtLocationOn(db, locationKey('h-box', '/srv/app'), () => null)).toEqual([]);
      if (old.noteCreated !== null) {
        expect(old.noteCreated).toBeGreaterThan(NOTE.removedProject);
        expect(getNoteLocationOn(db, old.noteCreated)).toBeNull();
      }
      expect(getNoteLocationOn(db, NOTE.line)).toBe(locationKey('h-build', '/home/dev/scratch'));
    }
    // Notes of a project removed earlier stay (no build deletes them).
    expect(listNotesOn(db, 'p-removed-earlier').map((n) => n.id)).toEqual([NOTE.removedProject]);

    // Agent tabs: whatever the older build did to the old file (its prune, a close, stripped fields) removes no
    // window record and no remembered tab; the new build lists every tab the older build lists.
    // A project whose connection the older build edited has a new home: its tabs stay on the host they ran on
    // (their records keep that address, checked below) and are not restored on the new one.
    const moved = old.done.includes('connectionEdited') ? [OLD_OPS.connectionEdited.id as string] : [];
    const recordsBefore = (before.newTables.agent_cockpit_windows as Array<{ id: string }>).map((r) => r.id).sort();
    const memory = agentMemory(dir, db, profile);
    memory.open();
    const recordsAfter = (dump(db).agent_cockpit_windows as Array<{ id: string }>).map((r) => r.id).sort();
    for (const id of recordsBefore) expect(recordsAfter, id).toContain(id);
    for (const id of moved) expect(memory.tabs(id)).toEqual([]);
    // What the older build learned about the new build's tabs is kept, so a restore resumes them (never forgets).
    const facts = old.agentFacts ?? [];
    if (facts.includes('noteTurn')) expect(memory.entry(FRESH.projectId, FRESH.claude)).toMatchObject({ conversed: true, tab: true });
    if (facts.includes('record')) expect(memory.entry(FRESH.projectId, FRESH.codex)).toMatchObject({ sessionId: FRESH.codexThread, tab: true });
    const steps = new Map(planRestore(memory.tabs(FRESH.projectId), []).map((step) => [step.agentId, step.kind]));
    if (facts.includes('noteTurn')) expect(steps.get(FRESH.claude)).toBe('resume');
    if (facts.includes('record')) expect(steps.get(FRESH.codex)).toBe('resume');
    // Without the update the tabs are still remembered (an older build's open removes nothing here).
    for (const agentId of [FRESH.claude, FRESH.codex]) expect(getWindowOn(db, agentId), agentId).toMatchObject({ projectId: FRESH.projectId });
    const listed = projects.map((p) => p.id);
    const reported = typeof old.resume === 'object' ? old.resume.tabs : null;
    const olderTabs = reported ?? oldFileTabs(dir, profile, listed);
    // The moved tab is still the target's here (record and memory), the older build listed it under its
    // origin, and nothing was deleted on either side.
    expect(getWindowOn(db, MOVED.agentId)).toMatchObject({ projectId: MOVED.to, kind: 'agent' });
    expect(memory.tabs(MOVED.to).map((t) => t.agentId)).toContain(MOVED.agentId);
    expect(memory.tabs(MOVED.from).map((t) => t.agentId)).not.toContain(MOVED.agentId);
    // An older build with tab memory (it lists the fresh tabs) lists the moved one under its origin; one before tab
    // memory (84f8bfd) lists no tabs at all, but its file still holds the entry under the origin.
    if ((olderTabs[FRESH.projectId] ?? []).includes(FRESH.claude)) expect(olderTabs[MOVED.from] ?? []).toContain(MOVED.agentId);
    expect(olderTabs[MOVED.to] ?? []).not.toContain(MOVED.agentId);
    if (typeof old.resume === 'object') {
      const file = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')) as { profiles: Record<string, Record<string, Record<string, unknown>>> };
      expect(file.profiles[profile]?.[MOVED.from]?.[MOVED.agentId], 'the older build kept the moved entry').toBeDefined();
    }
    for (const id of listed.filter((x) => !moved.includes(x))) {
      const mine = memory.tabs(id).map((t) => t.agentId);
      for (const agentId of olderTabs[id] ?? []) {
        if (agentId === MOVED.agentId) continue; // listed under its origin by the older build, the target's here
        expect(mine, `${id} ${agentId}`).toContain(agentId);
      }
    }

    // The native grok tab: its record and its entry are what the new build wrote, whatever the older build did to its
    // own file, so the tab is still the project's and a restore resumes it. An older build that does not know grok as
    // a harness listed it under no project (it restores, restarts and starts nothing for it).
    expect(getWindowOn(db, GROK.agentId)).toMatchObject({ projectId: GROK.projectId, kind: 'agent', hostId: 'local', harness: 'grok' });
    expect(memory.entry(GROK.projectId, GROK.agentId)).toMatchObject({ harness: 'grok', sessionId: GROK.sessionId, tab: true, title: GROK.title });
    expect(memory.tabs(GROK.projectId).map((t) => t.agentId)).toContain(GROK.agentId);
    expect(planRestore(memory.tabs(GROK.projectId), []).find((step) => step.agentId === GROK.agentId)?.kind).toBe('resume');
    if (old.grok && !old.grok.knows && reported) {
      for (const [id, tabs] of Object.entries(reported)) expect(tabs, `an older build without grok lists the grok tab under ${id}`).not.toContain(GROK.agentId);
    }

    // The agent on another host than its project's folder: the older build listed it under no project (it restores
    // and starts nothing for it), its file gained no entry of it, and the record and the entry are where and what
    // the new build wrote, so the new build still resumes it on THAT host.
    for (const [id, tabs] of Object.entries(olderTabs)) expect(tabs, `the older build lists the away agent under ${id}`).not.toContain(AWAY.agentId);
    expect(oldFileSectionsWith(dir, AWAY.agentId)).toEqual([]);
    expect(getWindowOn(db, AWAY.agentId)).toMatchObject({ projectId: AWAY.projectId, kind: 'agent', hostId: AWAY.hostId, conn: BUILD, directory: AWAY.cwd, harness: 'codex' });
    expect(awayEntryInFile(dir, profile)).toMatchObject({ projectId: AWAY.projectId, harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, tab: true, title: AWAY.title });
    expect(memory.on(AWAY.hostId).entry(AWAY.projectId, AWAY.agentId)).toMatchObject({ harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, tab: true });
    expect(memory.tabs(AWAY.projectId).map((t) => t.agentId)).not.toContain(AWAY.agentId);
    expect(planRestore(memory.on(AWAY.hostId).tabs(AWAY.projectId), []).map((step) => [step.agentId, step.kind])).toEqual([[AWAY.agentId, 'resume']]);
  });
  // The sweep of orphan side rows is lazy and removes only orphans (in its own start).
  if (old.done.includes('notes')) {
    startNewBuild(dir, (db) => {
      expect(sweepOrphanNoteLocationsOn(db)).toBe(1);
      expect(getNoteLocationOn(db, NOTE.line)).not.toBeNull();
    });
  }

  // A build that reads the version-2 file (the latest release): its own store ran over a copy of this profile.
  if (old.v2Reader) assertV2Reader(join(dirname(dir), 'v2-reader'), before, old.v2Reader, profile);
}

/**
 * The away agent after a build that READS the version-2 tab memory opened it and wrote to it (its own
 * `agentWindowFacts` over a copy of the profile, `scripts/compat/oldBuild.compat.ts`): that build listed it under no
 * project and read nothing for it through the project (so it restores, restarts and starts nothing), it kept the
 * entry under its host and the record as they were while rewriting the file, it mirrored nothing of it into the older
 * builds' file, and the new build then finds the tab again on that host.
 */
function assertV2Reader(copy: string, before: Before, report: V2ReaderReport, profile: string): void {
  expect(report.wrote, 'the version-2 reader rewrote the file').toBe(true);
  for (const [id, tabs] of Object.entries(report.tabs)) expect(tabs, `the version-2 reader lists the away agent under ${id}`).not.toContain(AWAY.agentId);
  expect(report.awayGet ?? null).toBeNull();
  expect(report.inOldFile).toEqual([]);
  expect(report.entry).toMatchObject({ projectId: AWAY.projectId, harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, tab: true, title: AWAY.title });
  const recordBefore = (before.newTables.agent_cockpit_windows as Array<{ id: string }>).find((r) => r.id === AWAY.agentId);
  expect(recordBefore).toBeDefined();
  expect(report.record).toEqual(recordBefore);
  // The native grok tab: that build kept its entry (rewriting the file) and its record row for row. A build that does
  // not know grok lists it under no project and hands its renderer a window of no known harness.
  expect(report.grok, 'the version-2 reader reported the grok tab').toBeDefined();
  expect(report.grok!.entry).toMatchObject({ projectId: GROK.projectId, harness: 'grok', sessionId: GROK.sessionId, tab: true, title: GROK.title });
  expect(report.grok!.record).toEqual((before.newTables.agent_cockpit_windows as Array<{ id: string }>).find((r) => r.id === GROK.agentId));
  expect(report.grok!.listed).toBe(report.grok!.knows);
  if (!report.grok!.knows) expect(report.grok!.info).toMatchObject({ harness: null });
  withDb(join(copy, 'store.db'), (db) => {
    const memory = agentMemory(copy, db, profile);
    memory.open();
    expect(getWindowOn(db, AWAY.agentId)).toMatchObject({ projectId: AWAY.projectId, kind: 'agent', hostId: AWAY.hostId, conn: BUILD, directory: AWAY.cwd });
    expect(awayEntryInFile(copy, profile)).toMatchObject({ projectId: AWAY.projectId, harness: 'codex', cwd: AWAY.cwd, sessionId: AWAY.sessionId, tab: true });
    expect(memory.on(AWAY.hostId).tabs(AWAY.projectId).map((t) => t.agentId)).toEqual([AWAY.agentId]);
    expect(memory.tabs(AWAY.projectId).map((t) => t.agentId)).not.toContain(AWAY.agentId);
    expect(oldFileSectionsWith(copy, AWAY.agentId)).toEqual([]);
  });
}

// ---- T14 on one profile --------------------------------------------------------------------------------

/**
 * T14 (database half) on the profile at `dir`, as the older build at its vintage left it: untouched,
 * complete, backup, idempotent. `reference` is a copy of the same profile opened by the previous build
 * (the migration list without step 4), the state every pre-existing object must still be in.
 */
async function assertT14(dir: string, manifest: FixtureManifest): Promise<void> {
  const reference = `${dir}-reference`;
  copyProfile(dir, reference);
  withDb(join(reference, 'store.db'), () => undefined, OLDER);
  const ref = withDb(join(reference, 'store.db'), (db) => ({
    objects: objects(db),
    dump: dump(db),
    projects: listProjectsOn(db),
    notes: Object.fromEntries(manifest.projects.map((p) => [p.id, listNotesOn(db, p.id)])),
    hosts: listHostRecordsOn(db),
  }));
  const preDump = withDb(join(dir, 'store.db'), (db) => dump(db));
  const filesBefore = fileShas(dir);

  startNewBuild(dir);

  const after = withDb(join(dir, 'store.db'), (db) => ({ objects: objects(db), dump: dump(db) }));
  // Untouched: every object the previous build has, with the same SQL; every one of its tables, row for row.
  for (const [name, sql] of Object.entries(ref.objects)) expect(after.objects[name], name).toBe(sql);
  for (const [t, rows] of Object.entries(ref.dump)) {
    if (t === 'migrations') continue;
    expect(after.dump[t], t).toEqual(rows);
  }
  expect((after.dump.migrations as Array<{ version: string }>).map((r) => r.version).sort()).toEqual(
    [...(ref.dump.migrations as Array<{ version: string }>).map((r) => r.version), ...STEP4_MIGRATIONS].sort(),
  );
  // Only the new tables and their two indexes are new, and nothing is in them but the backup pointer.
  expect(Object.keys(after.objects).filter((k) => !(k in ref.objects)).sort()).toEqual([
    'index:idx_agent_cockpit_windows_host',
    'index:idx_agent_cockpit_windows_project',
    ...NEW_TABLES.map((t) => `table:${t}`),
  ].sort());
  for (const t of NEW_TABLES.filter((t) => t !== 'agent_cockpit_model_meta')) expect(after.dump[t], t).toEqual([]);
  expect((after.dump.agent_cockpit_model_meta as Array<{ key: string }>).map((r) => r.key)).toEqual([MODEL_META_KEYS.backupDir]);
  // The profile files are byte-identical (nothing of step 4 lives in config.json).
  expect(fileShas(dir)).toEqual(filesBefore);

  // Complete: the store lists the same projects, notes and hosts; the derived panel location is the
  // default for the settings variant; every approved home still passes the real consent check.
  const listed = withDb(join(dir, 'store.db'), (db) => {
    expect(listProjectsOn(db)).toEqual(ref.projects);
    expect(listProjectsOn(db).map((p) => p.id).sort()).toEqual(manifest.projects.map((p) => p.id).sort());
    expect(listHostRecordsOn(db)).toEqual(ref.hosts);
    for (const p of manifest.projects) {
      expect(listNotesOn(db, p.id)).toEqual(ref.notes[p.id]);
      expect(effectivePanelLocation(getProjectMetaOn(db, p.id), manifest.variant.followTerminalCwd)).toEqual(
        manifest.variant.followTerminalCwd ? { mode: 'follow' } : { mode: 'pinned-home' },
      );
      // Every note lists under its project's home location.
      const home = homeLocation(db)(p.id)!;
      expect(listNotesAtLocationOn(db, home, homeLocation(db)).filter((n) => n.projectId === p.id)).toEqual(ref.notes[p.id]);
    }
    return listProjectsOn(db);
  });
  await consentStillAccepts(dir, manifest.approved, listed);

  // Backup: one complete backup, recorded, equal to the profile as the older build left it.
  const backups = readdirSync(join(dir, 'backups'));
  expect(backups).toHaveLength(1);
  const backupDir = join(dir, 'backups', backups[0]!);
  expect(existsSync(join(backupDir, BACKUP_MANIFEST))).toBe(true);
  withDb(join(dir, 'store.db'), (db) => expect(getModelMetaOn(db, MODEL_META_KEYS.backupDir)).toBe(backupDir));
  withDb(join(backupDir, 'store.db'), (db) => expect(dump(db)).toEqual(preDump));
  for (const f of ['config.json', 'agent-pane-resume.json', 'agent-permissions.json']) {
    expect(sha(join(backupDir, f)), f).toBe(filesBefore[f]);
  }

  // Idempotent: a second start changes no byte of the database or the files, and takes no backup.
  const dbSha = sha(join(dir, 'store.db'));
  expect(existsSync(join(dir, 'store.db-wal'))).toBe(false);
  startNewBuild(dir);
  expect(sha(join(dir, 'store.db'))).toBe(dbSha);
  expect(fileShas(dir)).toEqual(filesBefore);
  expect(readdirSync(join(dir, 'backups'))).toEqual(backups);

  // Panel-location adoption (run when the new build lists projects): it writes only agent_cockpit_project_meta, the default of
  // the settings variant, once; every older table stays row for row.
  withDb(join(dir, 'store.db'), (db) => {
    const ids = manifest.projects.map((p) => p.id);
    expect(adoptPanelLocations(db, ids, manifest.variant.followTerminalCwd)).toBe(ids.length);
    expect(adoptPanelLocations(db, ids, !manifest.variant.followTerminalCwd)).toBe(0);
    const adopted = dump(db);
    for (const [t, rows] of Object.entries(ref.dump)) {
      if (t === 'migrations') continue;
      expect(adopted[t], t).toEqual(rows);
    }
    for (const p of manifest.projects) {
      expect(getProjectMetaOn(db, p.id)!.panelLocation).toEqual(
        manifest.variant.followTerminalCwd ? { mode: 'follow' } : { mode: 'pinned-home' },
      );
    }
  });
  expect(fileShas(dir)).toEqual(filesBefore);
  rmSync(reference, { recursive: true, force: true });
}

// ---- normal suite (hermetic) ----------------------------------------------------------------------------

const VINTAGE_LIST = Object.keys(VINTAGES) as Vintage[];
const describeHermetic = dbUsable() && PHASE === undefined ? describe : describe.skip;

describeHermetic('step 4 persisted data (hermetic fixtures)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ac-step4-'));
  let n = 0;
  afterAll(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
  });

  /** A fresh fixture profile directory at `vintage`. */
  function fixture(
    vintage: Vintage,
    variant: ConfigVariant = CONFIG_VARIANTS[0]!,
    localBase?: string,
  ): { dir: string; manifest: FixtureManifest } {
    n += 1;
    const dir = join(root, `case-${n}`, PROFILE);
    const manifest = writeStep4Fixture(dir, {
      migrations,
      vintage,
      variant,
      localBase: localBase ?? join(root, `case-${n}`, 'work'),
      openDatabase: (file) => new Database(file),
    });
    return { dir, manifest };
  }

  it('the step-4 migrations only create new tables and indexes: no ALTER, UPDATE, DELETE, DROP, INSERT or foreign key', () => {
    const step4 = migrations.filter((m) => (STEP4_MIGRATIONS as readonly string[]).includes(m.version));
    expect(step4.map((m) => m.version)).toEqual([...STEP4_MIGRATIONS]);
    expect(migrations.slice(-STEP4_MIGRATIONS.length)).toEqual(step4); // appended, in order
    const older = new Database(':memory:');
    runMigrations(older, OLDER);
    const existing = new Set(Object.keys(objects(older)).map((k) => k.split(':')[1]!));
    older.close();
    for (const m of step4) {
      const sql = m.sql.replace(/--.*$/gm, '');
      expect(sql, m.version).not.toMatch(/\b(ALTER|UPDATE|DELETE|DROP|INSERT|REPLACE|REFERENCES|FOREIGN|TRIGGER)\b/i);
      const statements = sql.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
      expect(statements.length, m.version).toBeGreaterThan(0);
      for (const s of statements) {
        const created = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(s) ?? /^CREATE INDEX IF NOT EXISTS \w+ ON (\w+) \(/.exec(s);
        expect(created, `${m.version}: ${s}`).not.toBeNull();
        expect(NEW_TABLES, `${m.version} touches ${created![1]}`).toContain(created![1]);
        expect(existing.has(created![1]!), `${m.version} touches an existing table`).toBe(false);
      }
    }
  });

  for (const vintage of VINTAGE_LIST) {
    for (const variant of CONFIG_VARIANTS) {
      it(`T14 on a ${vintage} profile (${variant.name}): untouched, complete, backed up, idempotent`, async () => {
        const { dir, manifest } = fixture(vintage, variant);
        expect(manifest.migrations.at(-1)).toBe(VINTAGES[vintage]);
        await assertT14(dir, manifest);
      });
    }

    it(`2.2 on a ${vintage} profile: an older build runs after the new one, and the new one starts again`, () => {
      const { dir, manifest } = fixture(vintage, CONFIG_VARIANTS[1]!);
      startNewBuild(dir, (db) => {
        useNewTables(db, manifest);
        importAgentMemory(dir, db, manifest);
        openFreshTabs(dir, db, manifest);
        openAwayTab(dir, db, manifest);
        openGrokTab(dir, db, manifest);
        keepSessionLevels(dir);
      });
      const before = snapshotBefore(dir);
      const old = simulateOlderBuild(join(dir, 'store.db'), manifest.profileA);
      assertAfterOlderBuild(dir, before, old, manifest.variant, manifest.profileA);
    });

    it(`a failure in each step-4 migration of a ${vintage} profile leaves a prefix that a repeat completes`, () => {
      const work = join(root, `failure-work-${vintage}`); // one set of local roots, so the rows compare equal
      const clean = fixture(vintage, CONFIG_VARIANTS[0]!, work);
      startNewBuild(clean.dir);
      const target = withDb(join(clean.dir, 'store.db'), (db) => {
        const d = dump(db);
        delete d.agent_cockpit_model_meta; // holds the (per-profile) backup path
        return { objects: objects(db), dump: d };
      });
      for (const version of STEP4_MIGRATIONS) {
        const { dir } = fixture(vintage, CONFIG_VARIANTS[0]!, work);
        const pre = withDb(join(dir, 'store.db'), (db) => dump(db));
        const at = migrations.findIndex((m) => m.version === version);
        const original = migrations[at]!;
        migrations[at] = { ...original, sql: `${original.sql}\nCREATE TABLE step4_partial (x);\nSELECT no_such_function();` };
        try {
          expect(() => startNewBuild(dir)).toThrow(/no such function/);
        } finally {
          migrations[at] = original;
        }
        const mid = withDb(join(dir, 'store.db'), (db) => ({ objects: objects(db), applied: (db.prepare('SELECT version FROM migrations').all() as Array<{ version: string }>).map((r) => r.version) }));
        expect(mid.applied, version).not.toContain(version);
        expect(Object.keys(mid.objects), version).not.toContain('table:step4_partial');
        // The backup was taken before anything was migrated and equals the pre-state.
        const backups = readdirSync(join(dir, 'backups'));
        expect(backups).toHaveLength(1);
        withDb(join(dir, 'backups', backups[0]!, 'store.db'), (db) => expect(dump(db)).toEqual(pre));
        // A repeat completes to the same state as a clean run. While 0015 is not applied the repeat takes a
        // backup of its own (a new directory; the first is kept); after that it takes none and records the
        // newest complete one.
        startNewBuild(dir);
        const after = readdirSync(join(dir, 'backups')).sort();
        expect(after, version).toHaveLength(version === STEP4_MIGRATIONS[0] ? 2 : 1);
        expect(after).toEqual(expect.arrayContaining(backups));
        const done = withDb(join(dir, 'store.db'), (db) => {
          const recorded = version === STEP4_MIGRATIONS[0] ? after.find((b) => !backups.includes(b))! : backups[0]!;
          expect(getModelMetaOn(db, MODEL_META_KEYS.backupDir)).toBe(join(dir, 'backups', recorded));
          const d = dump(db);
          delete d.agent_cockpit_model_meta;
          return { objects: objects(db), dump: d };
        });
        expect(done, version).toEqual(target);
      }
    });

    it(`a failed backup of a ${vintage} profile migrates nothing; Retry after the cause is gone completes`, () => {
      const { dir } = fixture(vintage);
      const pre = withDb(join(dir, 'store.db'), (db) => ({ objects: objects(db), dump: dump(db) }));
      const filesBefore = fileShas(dir);
      writeFileSync(join(dir, 'backups'), 'a file where the backup directory goes');
      expect(() => startNewBuild(dir)).toThrow(expect.objectContaining({ name: 'StoreBackupError', step: 'prepare' }));
      expect(withDb(join(dir, 'store.db'), (db) => ({ objects: objects(db), dump: dump(db) }))).toEqual(pre);
      expect(fileShas(dir)).toEqual(filesBefore);
      // A file the backup cannot read fails at copy-files: the attempt is left incomplete, nothing migrated.
      rmSync(join(dir, 'backups'));
      const permissions = readFileSync(join(dir, 'agent-permissions.json'));
      rmSync(join(dir, 'agent-permissions.json'));
      mkdirSync(join(dir, 'agent-permissions.json'));
      expect(() => startNewBuild(dir)).toThrow(expect.objectContaining({ step: 'copy-files' }));
      expect(withDb(join(dir, 'store.db'), (db) => dump(db))).toEqual(pre.dump);
      const [leftover] = readdirSync(join(dir, 'backups'));
      expect(existsSync(join(dir, 'backups', leftover!, BACKUP_MANIFEST))).toBe(false);
      rmSync(join(dir, 'agent-permissions.json'), { recursive: true });
      writeFileSync(join(dir, 'agent-permissions.json'), permissions);
      startNewBuild(dir);
      const backups = readdirSync(join(dir, 'backups')).sort();
      expect(backups).toHaveLength(2);
      expect(backups).toContain(leftover);
      expect(existsSync(join(dir, 'backups', leftover!, BACKUP_MANIFEST))).toBe(false); // kept as it was
      withDb(join(dir, 'store.db'), (db) =>
        expect((db.prepare('SELECT version FROM migrations').all() as Array<{ version: string }>).map((r) => r.version)).toEqual(
          expect.arrayContaining([...STEP4_MIGRATIONS]),
        ),
      );
    });
  }

  it('a fresh profile takes no backup and the older build still opens what the new one created', () => {
    const dir = join(root, 'fresh', PROFILE);
    mkdirSync(dir, { recursive: true });
    startNewBuild(dir, (db) => addProjectOn(db, { label: 'p', connection: { kind: 'local', rootPath: '/p' } }));
    expect(existsSync(join(dir, 'backups'))).toBe(false);
    withDb(join(dir, 'store.db'), (db) => expect(listProjectsOn(db).map((p) => p.label)).toEqual(['p']), OLDER);
  });

  it('the fixture covers plan section 2.6 at every vintage', () => {
    for (const vintage of VINTAGE_LIST) {
      const { dir, manifest } = fixture(vintage);
      const local = manifest.projects.filter((p) => p.connection.kind === 'local');
      const remote = manifest.projects.filter((p) => p.connection.kind === 'remote');
      expect(local).toHaveLength(3);
      expect(remote).toHaveLength(6);
      expect(local.some((p) => homeRoot(p).includes(' ') && homeRoot(p).includes('#'))).toBe(true);
      const identities = new Set(remote.map((p) => {
        const c = p.connection as { user: string; host: string; port: number; identityPath?: string };
        return `${c.user}@${c.host}:${c.port}:${c.identityPath ?? ''}`;
      }));
      expect(identities.size).toBe(4); // three after the alias resolves, plus one account under a second key
      expect(manifest.migrations.at(-1)).toBe(VINTAGES[vintage]);
      withDb(join(dir, 'store.db'), (db) => {
        expect((db.prepare('SELECT DISTINCT target_kind FROM agent_cockpit_notes').all() as Array<{ target_kind: string }>).map((r) => r.target_kind).sort()).toEqual(
          ['bead', 'block', 'file', 'hunk', 'project', 'worktree'],
        );
      });
      const resume = JSON.parse(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')) as { profiles: Record<string, unknown> };
      expect(Object.keys(resume.profiles)).toHaveLength(2);
      expect(readFileSync(join(dir, 'agent-pane-resume.json'), 'utf8')).toMatch(/"halted"[\s\S]*"tries"[\s\S]*"closed"/);
    }
  });

  it('the migration cut matches the vintage', () => {
    expect(migrationsAt(migrations, '0009').at(-1)!.version).toBe('0009_agent_cockpit_notes');
    expect(() => migrationsAt(migrations.slice(0, 3), '0014')).toThrow();
  });
});

// ---- compat phases (scripts/compat/previous-build.mjs) -------------------------------------------------

describe.runIf(PHASE === 'migrate')('compat: the new build migrates each older-commit fixture', () => {
  for (const vintage of VINTAGE_LIST) {
    it(`v${vintage}: T14, then the new build uses its tables`, async () => {
      const src = join(COMPAT_WORK, 'fixtures', `v${vintage}`);
      const manifest = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8')) as FixtureManifest;
      const dir = join(COMPAT_WORK, 'migrated', `v${vintage}`, PROFILE);
      copyProfile(join(src, PROFILE), dir);
      await assertT14(dir, manifest);
      startNewBuild(dir, (db) => {
        useNewTables(db, manifest);
        importAgentMemory(dir, db, manifest);
        openFreshTabs(dir, db, manifest);
        openAwayTab(dir, db, manifest);
        openGrokTab(dir, db, manifest);
        keepSessionLevels(dir);
      });
      writeFileSync(join(dirname(dir), 'before.json'), JSON.stringify(snapshotBefore(dir), null, 2) + '\n');
      writeFileSync(join(dirname(dir), 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    });
  }
});

/**
 * The fact updates each default older build of scripts/compat/previous-build.mjs can make on the new build's fresh
 * tabs (by commit prefix): asserted, so a build that stops making its update fails instead of skipping the checks.
 */
const AGENT_FACTS_BY_BUILD: Record<string, string[]> = {
  '0db25b6': ['noteTurn', 'record'],
  '1844cc4': ['noteTurn', 'record'],
  '84f8bfd': ['record'], // resume facts, before `noteTurn`
  '97efa23': [], // no resume file at all
};

/**
 * Which default older builds have panel locations, and so report how they showed the fixture's pin on another host
 * (`OldBuildReport.panelPin`): a harness that stopped reading it would otherwise pass by saying nothing.
 */
const PANEL_PIN_BY_BUILD: Record<string, boolean> = {
  '39b29b0': true,
  '65d172e': false,
  '0db25b6': false,
  '1844cc4': false,
  '84f8bfd': false,
  '97efa23': false,
};

/** The default older builds that read the version-2 agent tab memory (by commit prefix). */
const V2_READER_BUILDS = ['39b29b0'];

describe.runIf(PHASE === 'reopen')('compat: the new build starts on a copy an older build used', () => {
  const run = process.env.COMPAT_RUN ?? '';
  const expectedFacts = AGENT_FACTS_BY_BUILD[basename(run).slice(0, 7)];
  const showsPanelPin = PANEL_PIN_BY_BUILD[basename(run).slice(0, 7)];
  for (const vintage of VINTAGE_LIST) {
    it(`v${vintage}: plan 2.2 row by row against the real older build's operations`, () => {
      const base = join(run, `v${vintage}`);
      const dir = join(base, PROFILE);
      const before = JSON.parse(readFileSync(join(COMPAT_WORK, 'migrated', `v${vintage}`, 'before.json'), 'utf8')) as Before;
      const manifest = JSON.parse(readFileSync(join(COMPAT_WORK, 'migrated', `v${vintage}`, 'manifest.json'), 'utf8')) as FixtureManifest;
      const obs = JSON.parse(readFileSync(join(base, 'old-build.json'), 'utf8')) as OldBuildReport & {
        config: { droppedKeys: string[] };
      };
      // "Saves settings": nothing of step 4 is in config.json, so whatever the older build drops is not ours.
      // (What it drops is a known pre-existing risk, reported by the summary, never counted as a pass.)
      const config = JSON.parse(readFileSync(join(COMPAT_WORK, 'fixtures', `v${vintage}`, PROFILE, 'config.json'), 'utf8')) as Record<string, unknown>;
      for (const key of obs.config.droppedKeys) expect(Object.keys(config)).toContain(key);
      // A default build made exactly its updates (a build named on the command line: what it reports).
      if (expectedFacts) expect(obs.agentFacts ?? []).toEqual(expectedFacts);
      // A default build with panel locations reported how it showed the pin on another host; one without said so.
      if (showsPanelPin !== undefined) expect(typeof obs.panelPin).toBe(showsPanelPin ? 'object' : 'string');
      // A default build that reads the version-2 tab memory ran its own store (never skipped silently).
      if (V2_READER_BUILDS.includes(basename(run).slice(0, 7))) expect(obs.v2Reader, 'the version-2 reader report').toBeDefined();
      assertAfterOlderBuild(dir, before, obs, manifest.variant, manifest.profileA);
    });

    // docs/DESIGN.md "Agent permission defaults (persisted data)": the REAL older build saved a setting on this
    // profile (scripts/compat/oldBuild.compat.ts). Depending on its age it kept the stored defaults, dropped `agy`,
    // or dropped the whole key. Whatever it did, this build reads each harness as what the file still stores or as
    // Ask, never as an auto mode (no fixture stores one), also after the one-time conversion ran on that file.
    it(`v${vintage}: agent permission defaults after the older build's settings save are the stored value or Ask, never Auto`, () => {
      const manifest = JSON.parse(readFileSync(join(COMPAT_WORK, 'migrated', `v${vintage}`, 'manifest.json'), 'utf8')) as FixtureManifest;
      const stored = manifest.variant.agentPermissions;
      const work = join(run, `v${vintage}`, 'permission-defaults');
      copyProfile(join(run, `v${vintage}`, PROFILE), work);
      const file = join(work, 'config.json');
      const left = JSON.parse(readFileSync(file, 'utf8')) as { agentPermissions?: Record<string, Record<string, unknown> | undefined> };
      const store = (): ConfigStore => new ConfigStore({ path: () => file, profileDir: () => work });

      const read = store().load().agentPermissions;
      const kept = left.agentPermissions;
      // What a harness had before the older build ran: the fixture's stored value, or nothing (one variant stores
      // no `agy`), which is Ask. A newer older build writes its own default (Ask) in for a harness the file lacked.
      const was = (h: 'claude' | 'codex' | 'agy'): Record<string, unknown> => stored[h] ?? ASK_PERMISSIONS[h];
      // Each harness: what the older build left in the file when it left it, else Ask.
      for (const h of ['claude', 'codex', 'agy'] as const) {
        expect(read[h]).toEqual(kept?.[h] ? was(h) : ASK_PERMISSIONS[h]);
        // The older build's save changed nothing it kept.
        if (kept?.[h]) expect(kept[h]).toEqual(was(h));
      }
      expect(JSON.stringify(read)).not.toMatch(/auto/);

      // The one-time conversion on this file, with its marker in the profile's real database: only a harness whose
      // EARLIER DEFAULT is still stored becomes Auto; one the older build dropped stays Ask.
      const expected = convertOldPermissionDefaults(kept);
      const text = readFileSync(file, 'utf8');
      startNewBuild(work, (db) => {
        const deps = () => ({
          marker: autoDefaultMarkerOn(db),
          config: { path: () => file, readStored: () => store().readStored(), save: (patch: Parameters<ConfigStore['save']>[0]) => store().save(patch) },
          log: () => undefined,
        });
        expect(migrateAgentPermissionDefaults(deps())).toBe(expected ? 'converted' : 'nothing-to-convert');
        expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault)).not.toBeNull();
        expect(migrateAgentPermissionDefaults(deps())).toBe('done-before');

        // The one-time notice over the same two rows: due only when the conversion changed something, naming
        // exactly what it converted and the backup that exists beside the file; never due a second time.
        const afterConversion = readFileSync(file, 'utf8');
        const notice = () =>
          createPermissionDefaultsNotice({
            conversion: () => getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault),
            shown: {
              get: () => getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice),
              set: (value) => setModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice, value),
            },
            folder: () => work,
            log: () => undefined,
          });
        const told = notice().take();
        if (expected) {
          expect(told).toEqual({ converted: expected.converted, backup: 'config.json.pre-auto-default.bak', folder: work });
          expect(existsSync(join(told!.folder, told!.backup!))).toBe(true);
          expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice)).not.toBeNull();
        } else {
          expect(told).toBeNull();
          expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice)).toBeNull();
        }
        expect(notice().take()).toBeNull();
        expect(readFileSync(file, 'utf8')).toBe(afterConversion);
      });
      const after = store().load().agentPermissions;
      if (expected) {
        expect(after).toEqual(expected.permissions);
        expect(readFileSync(`${file}.pre-auto-default.bak`, 'utf8')).toBe(text);
      } else {
        expect(readFileSync(file, 'utf8')).toBe(text);
        expect(after).toEqual(read);
      }
      for (const h of ['claude', 'codex', 'agy'] as const) {
        if (!kept?.[h]) expect(after[h]).toEqual(ASK_PERMISSIONS[h]);
        else if (!expected?.converted.includes(h)) expect(after[h]).toEqual(was(h));
      }
    });
  }
});
