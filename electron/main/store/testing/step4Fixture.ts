/**
 * Synthetic profile fixtures for the host and project model persisted-data checks (docs/DESIGN.md "Projects and windows (persisted data)",
 * plan section 2.6): a profile directory as an older build left it, at a chosen schema vintage, with
 * placeholder data covering the awkward cases. Used by `store/step4Migration.test.ts` (with the current
 * migration list cut at the vintage) and by `scripts/fixtures/make-profile.mjs` (with the list read from
 * an older commit), so both build the same profile.
 *
 * Runs under vitest and under Node's own type stripping: no imports beyond `node:` built-ins, no
 * TypeScript-only runtime syntax. Never reads or writes a real profile; the caller chooses `dir`.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The part of a better-sqlite3 database the fixture uses (the caller supplies the driver). */
export interface FixtureDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  pragma(source: string): unknown;
  transaction(fn: () => void): () => void;
  close(): unknown;
}

export interface FixtureMigration {
  version: string;
  sql: string;
}

export type FixtureBackend = 'control-mode' | 'session-per-tab' | 'cockpit-mux';

export interface ConfigVariant {
  name: string;
  followTerminalCwd: boolean;
  terminalBackend: FixtureBackend;
  /**
   * The stored agent permission defaults (docs/DESIGN.md "Agent permission defaults (persisted data)"), as plain
   * data: no variant stores an auto mode, so any Auto read back after an older build's settings save came from
   * nowhere.
   */
  agentPermissions: Record<string, Record<string, string>>;
}

/** The earlier shipped default (Ask) on every harness, as every build wrote it on any save. */
const STORED_ASK: ConfigVariant['agentPermissions'] = {
  claude: { permissionMode: 'default' },
  codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  agy: { agyLevel: 'default' },
};
/** Choices the user made: Plan, Read Only, Accept edits. */
const STORED_CHOICES: ConfigVariant['agentPermissions'] = {
  claude: { permissionMode: 'plan' },
  codex: { approvalPolicy: 'on-request', sandbox: 'read-only' },
  agy: { agyLevel: 'accept-edits' },
};
/** A file from before agy had a default: Claude at Ask, a Codex choice, no agy key. */
const STORED_WITHOUT_AGY: ConfigVariant['agentPermissions'] = {
  claude: { permissionMode: 'default' },
  codex: { approvalPolicy: 'untrusted', sandbox: 'read-only' },
};

/** "followTerminalCwd on in one variant and off in another, each terminalBackend". */
export const CONFIG_VARIANTS: readonly ConfigVariant[] = [
  { name: 'control-mode, follow off', followTerminalCwd: false, terminalBackend: 'control-mode', agentPermissions: STORED_ASK },
  { name: 'session-per-tab, follow on', followTerminalCwd: true, terminalBackend: 'session-per-tab', agentPermissions: STORED_CHOICES },
  { name: 'cockpit-mux, follow off', followTerminalCwd: false, terminalBackend: 'cockpit-mux', agentPermissions: STORED_WITHOUT_AGY },
];

/** The three schema vintages: the last migration an older build had. */
export const VINTAGES = {
  '0009': '0009_agent_cockpit_notes',
  '0013': '0013_agent_cockpit_note_resolved',
  '0014': '0014_agent_cockpit_hosts',
} as const;

export type Vintage = keyof typeof VINTAGES;

/** The migrations an older build at `vintage` had (migrations are append-only and never edited). */
export function migrationsAt<M extends FixtureMigration>(list: readonly M[], vintage: Vintage): M[] {
  const last = VINTAGES[vintage];
  const at = list.findIndex((m) => m.version === last);
  if (at < 0) throw new Error(`the migration list has no ${last}`);
  return list.slice(0, at + 1);
}

export interface FixtureProject {
  id: string;
  label: string;
  connection:
    | { kind: 'local'; rootPath: string }
    | { kind: 'remote'; host: string; user: string; port: number; remotePath: string; identityPath?: string };
  sortOrder: number;
  runCommand: string | null;
}

export interface FixtureManifest {
  vintage: Vintage;
  migrations: string[];
  variant: ConfigVariant;
  projects: FixtureProject[];
  activeProjectId: string;
  /** Consent entries the fixture approved (harness, stored entry). */
  approved: Array<{ harness: 'claude' | 'codex' | 'pi'; projectId: string; entry: string }>;
  /** A project that notes still name but the table no longer has. */
  removedProjectId: string;
  profileA: string;
  profileB: string;
  files: string[];
}

/** The profile files every fixture has beside `store.db`. */
export const FIXTURE_FILES = ['config.json', 'agent-pane-resume.json', 'agent-permissions.json', 'localstorage.json'];

/** The `hostLinkKey` identity form (`JSON [user, host, port, identity file, known_hosts, tofu]`). */
const identityKey = (user: string, host: string, port: number, identityPath: string | null = null): string =>
  JSON.stringify([user, host, port, identityPath, null, true]);

function columns(db: FixtureDatabase, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
}

function insert(db: FixtureDatabase, table: string, values: Record<string, unknown>): void {
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(
    ...names.map((n) => values[n]),
  );
}

/**
 * Write a profile directory at `dir` (store.db, config.json, agent-pane-resume.json,
 * agent-permissions.json, localstorage.json) as an older build at `vintage` left it. Local project roots
 * are created under `localBase` (real directories, so consent's realpath resolves them).
 */
export function writeStep4Fixture(
  dir: string,
  opts: {
    migrations: readonly FixtureMigration[];
    vintage: Vintage;
    openDatabase: (file: string) => FixtureDatabase;
    variant: ConfigVariant;
    localBase: string;
  },
): FixtureManifest {
  const list = migrationsAt(opts.migrations, opts.vintage);
  mkdirSync(dir, { recursive: true });
  const local = (name: string): string => {
    const p = join(opts.localBase, name);
    mkdirSync(p, { recursive: true });
    return realpathSync(p);
  };
  const projects: FixtureProject[] = [
    { id: 'p-local-1', label: 'a b#c', connection: { kind: 'local', rootPath: local('a b#c') }, sortOrder: 0, runCommand: 'npm test' },
    { id: 'p-local-2', label: 'notarepo', connection: { kind: 'local', rootPath: local('notarepo') }, sortOrder: 5, runCommand: null },
    { id: 'p-local-3', label: 'lib', connection: { kind: 'local', rootPath: local('lib') }, sortOrder: 5, runCommand: null },
    // Identity A (u@box:22): two projects. An alias of the same machine. The same account under a second
    // identity file. Identity C on a non-default port.
    { id: 'p-remote-1', label: 'app', connection: { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv/app' }, sortOrder: 9, runCommand: null },
    { id: 'p-remote-2', label: 'web', connection: { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv/web' }, sortOrder: 12, runCommand: 'make run' },
    { id: 'p-remote-3', label: 'api', connection: { kind: 'remote', host: 'box-alias', user: 'u', port: 22, remotePath: '/srv/api' }, sortOrder: 12, runCommand: null },
    { id: 'p-remote-4', label: 'tools', connection: { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv/tools', identityPath: '/keys/id_b' }, sortOrder: 20, runCommand: null },
    { id: 'p-remote-5', label: 'svc', connection: { kind: 'remote', host: 'build', user: 'dev', port: 2222, remotePath: '/home/dev/svc' }, sortOrder: 30, runCommand: 'go run .' },
    { id: 'p-remote-6', label: 'svc2', connection: { kind: 'remote', host: 'build', user: 'dev', port: 2222, remotePath: '/home/dev/svc2' }, sortOrder: 31, runCommand: null },
  ];
  const activeProjectId = 'p-remote-1';
  const removedProjectId = 'p-removed-earlier';
  const created = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i)).toISOString();

  const db = opts.openDatabase(join(dir, 'store.db'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    // The runner's algorithm (store/sqlite.ts runMigrations, unchanged since it was written).
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
    for (const m of list) {
      db.transaction(() => {
        db.exec(m.sql);
        db.prepare('INSERT INTO migrations (version) VALUES (?)').run(m.version);
      })();
    }
    const pcols = columns(db, 'agent_cockpit_projects');
    projects.forEach((p, i) => {
      const row: Record<string, unknown> = {
        id: p.id,
        label: p.label,
        kind: p.connection.kind,
        connection_json: JSON.stringify(p.connection),
        created_at: created(i),
        last_active_at: i % 3 === 0 ? created(i + 10) : null,
      };
      if (pcols.has('sort_order')) row.sort_order = p.sortOrder;
      if (pcols.has('run_command')) row.run_command = p.runCommand;
      insert(db, 'agent_cockpit_projects', row);
    });
    insert(db, 'agent_cockpit_active_project', { singleton: 0, id: activeProjectId });

    const ncols = columns(db, 'agent_cockpit_notes');
    const notes: Array<Record<string, unknown>> = [
      { project_id: 'p-local-1', target_kind: 'project', target_id: '', body: 'project note' },
      { project_id: 'p-local-1', target_kind: 'worktree', target_id: '/wt', body: 'worktree note' },
      { project_id: 'p-local-1', target_kind: 'file', target_id: 'src/a b#c.ts', body: 'line note', line: 3, anchor_text: 'const x = 1;' },
      { project_id: 'p-remote-1', target_kind: 'hunk', target_id: 'src/app.ts#h1', body: 'hunk note' },
      { project_id: 'p-remote-1', target_kind: 'block', target_id: 'README.md#b2', body: 'block note', resolved_at: '2026-02-01T00:00:00.000Z' },
      { project_id: 'p-remote-5', target_kind: 'bead', target_id: 'x-1', body: 'bead note' },
      { project_id: removedProjectId, target_kind: 'file', target_id: 'gone.ts', body: 'note of a removed project' },
    ];
    notes.forEach((n, i) => {
      const row: Record<string, unknown> = {
        project_id: n.project_id,
        target_kind: n.target_kind,
        target_id: n.target_id,
        body: n.body,
        created_at: created(i),
        updated_at: created(i),
      };
      for (const k of ['line', 'anchor_text', 'resolved_at']) if (ncols.has(k)) row[k] = n[k] ?? null;
      insert(db, 'agent_cockpit_notes', row);
    });

    const tables = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name));
    if (tables.has('agent_cockpit_hosts')) {
      insert(db, 'agent_cockpit_hosts', { id: 'h-box', identity_key: identityKey('u', 'box', 22), label: 'Box', created_at: created(0) });
      insert(db, 'agent_cockpit_hosts', { id: 'h-build', identity_key: identityKey('dev', 'build', 2222), label: null, created_at: created(1) });
      insert(db, 'agent_cockpit_hosts', { id: 'h-gone', identity_key: identityKey('old', 'gone', 22), label: 'Gone', created_at: created(2) });
    }
  } finally {
    db.close();
  }

  const profileA = createHash('sha256').update('agent-cockpit:fixture-profile-A').digest('hex');
  const profileB = createHash('sha256').update('agent-cockpit:fixture-profile-B').digest('hex');
  const rootOf = (id: string): string => {
    const c = projects.find((p) => p.id === id)!.connection;
    return c.kind === 'local' ? c.rootPath : c.remotePath;
  };
  const approved: FixtureManifest['approved'] = [
    { harness: 'claude', projectId: 'p-local-1', entry: rootOf('p-local-1') },
    { harness: 'pi', projectId: 'p-local-2', entry: rootOf('p-local-2') },
    { harness: 'claude', projectId: 'p-remote-1', entry: 'remote:u@box:22:/srv/app' },
    { harness: 'codex', projectId: 'p-remote-5', entry: 'remote:dev@build:2222:/home/dev/svc' },
  ];
  const consent: Record<string, string[]> = { claude: [], codex: [], pi: [] };
  for (const a of approved) consent[a.harness]!.push(a.entry);

  const config = {
    theme: 'solarized-light',
    fontSize: 13,
    terminalBackend: opts.variant.terminalBackend,
    followTerminalCwd: opts.variant.followTerminalCwd,
    agentConsent: consent,
    agentPermissions: opts.variant.agentPermissions,
    agentIdleMinutes: 45,
    // A key no build knows: shows what an older build's settings save does to unknown keys.
    futureKeyFromANewerBuild: { firstRunShown: true },
  };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n');

  const resume = {
    version: 1,
    profiles: {
      [profileA]: {
        'p-local-1': {
          'agent-a1': { harness: 'claude', cwd: rootOf('p-local-1'), sessionId: 'sess-0001-aaaa', conversed: true, tab: true, placed: true, title: 'Main' },
          'agent-a2': { harness: 'pi', cwd: rootOf('p-local-1'), sessionId: 'pi-sess-00000001', tab: true, title: 'Pi' },
        },
        // A pre-tab-memory entry (an older build wrote only these three facts).
        'p-local-2': { 'agent-a6': { harness: 'codex', cwd: rootOf('p-local-2'), sessionId: 'thr-00000006' } },
        'p-remote-1': {
          'agent-a3': { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-00000003', tab: true, halted: 'start failed', tries: 2 },
          'agent-a4': { harness: 'claude', cwd: '/srv/app', sessionId: null, closed: true },
        },
        'p-ghost': { 'agent-a5': { harness: 'claude', cwd: '/gone', sessionId: 'sess-0005-eeee', tab: true, title: 'Ghost' } },
      },
      [profileB]: { 'p-other': { 'agent-b1': { harness: 'claude', cwd: '/b', sessionId: 'sess-b001-bbbb', tab: true } } },
    },
  };
  writeFileSync(join(dir, 'agent-pane-resume.json'), JSON.stringify(resume, null, 2) + '\n');
  writeFileSync(
    join(dir, 'agent-permissions.json'),
    JSON.stringify({ version: 1, agents: { 'agent-a1': { mode: 'default' }, 'agent-a3': { mode: 'plan' } } }, null, 2) + '\n',
  );
  const ls: Record<string, string> = {};
  for (const p of projects) {
    ls[`agent-cockpit:layout:v8:${p.id}:edit`] = '{"grid":{}}';
    ls[`agent-cockpit:layout:v8:${p.id}:review`] = '{"grid":{}}';
    ls[`agent-cockpit:view:${p.id}`] = 'edit';
    ls[`agent-cockpit:tabs:${p.id}`] = JSON.stringify({ order: ['agent:agent-a1'], active: 'agent:agent-a1' });
    ls[`agent-cockpit:tab-labels:${p.id}`] = JSON.stringify({ 'agent:agent-a1': 'Main' });
    ls[`agent-cockpit:focus:panel:v1:${p.id}`] = 'terminal';
    ls[`agent-cockpit:content-tabs:v1:${p.id}`] = '[]';
    ls[`agent-cockpit:run-recent:${p.id}`] = '["npm test"]';
    ls[`agent-cockpit:workgraph-view:v1:${p.id}`] = 'tree';
  }
  writeFileSync(join(dir, 'localstorage.json'), JSON.stringify(ls, null, 2) + '\n');

  return {
    vintage: opts.vintage,
    migrations: list.map((m) => m.version),
    variant: opts.variant,
    projects,
    activeProjectId,
    approved,
    removedProjectId,
    profileA,
    profileB,
    files: FIXTURE_FILES,
  };
}
