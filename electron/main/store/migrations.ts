/**
 * Migrations applied in order at app start. Each entry must be idempotent
 * conceptually (we only run unseen versions), and the `version` string must
 * never change after release.
 *
 * Add new migrations as new entries at the end.
 */

export interface Migration {
  version: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    version: '0001_init',
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: '0002_layouts',
    sql: `
      CREATE TABLE IF NOT EXISTS layouts (
        scope TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: '0003_layouts_project_scope',
    sql: `
      -- layouts.scope already supports namespacing (e.g. 'global', 'project:<id>').
      -- This migration is a no-op placeholder for the LA4 contract; logic lives
      -- in the layout service.
      SELECT 1;
    `,
  },
  {
    version: '0004_projects',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        last_opened_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_projects_last_opened ON projects (last_opened_at);
    `,
  },
  {
    version: '0005_review_state',
    sql: `
      CREATE TABLE IF NOT EXISTS review_state (
        project_id TEXT NOT NULL,
        worktree TEXT NOT NULL,
        baseline TEXT NOT NULL,
        file_path TEXT NOT NULL,
        hunk_id TEXT NOT NULL DEFAULT '',
        block_id TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        reviewed_at TEXT NOT NULL DEFAULT (datetime('now')),
        stale INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, worktree, baseline, file_path, hunk_id, block_id),
        FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_review_state_worktree ON review_state (project_id, worktree);
      CREATE INDEX IF NOT EXISTS idx_review_state_stale ON review_state (stale);
    `,
  },
  {
    version: '0006_notes',
    sql: `
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_notes_target ON notes (project_id, target_kind, target_id);
    `,
  },
  {
    version: '0007_since_seen',
    sql: `
      CREATE TABLE IF NOT EXISTS review_passes (
        project_id TEXT NOT NULL,
        worktree TEXT NOT NULL,
        baseline TEXT NOT NULL,
        started_at TEXT NOT NULL,
        PRIMARY KEY (project_id, worktree, baseline),
        FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS since_seen (
        project_id TEXT NOT NULL,
        worktree TEXT NOT NULL,
        baseline TEXT NOT NULL,
        file_path TEXT NOT NULL,
        hunk_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (project_id, worktree, baseline, file_path, hunk_id),
        FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_since_seen_time ON since_seen (seen_at);
    `,
  },
  {
    version: '0008_agent_cockpit_projects',
    sql: `
      -- App-local cockpit project model: a registry of projects (local or
      -- remote) the user has added, plus a single-row pointer to the active one.
      -- This is independent of the v1 'projects' table and stores the full
      -- ConnectionSpec as JSON.
      CREATE TABLE IF NOT EXISTS agent_cockpit_projects (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('local','remote')),
        connection_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_active_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_cockpit_projects_last_active
        ON agent_cockpit_projects (last_active_at);

      -- Single-row pointer table for the active cockpit project. The CHECK on a
      -- constant primary key enforces at most one row.
      CREATE TABLE IF NOT EXISTS agent_cockpit_active_project (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 0),
        id TEXT
      );
    `,
  },
  {
    version: '0009_agent_cockpit_notes',
    sql: `
      -- App-local review notes against a project/worktree/file/hunk/block/bead
      -- target.
      CREATE TABLE IF NOT EXISTS agent_cockpit_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_cockpit_notes_project ON agent_cockpit_notes (project_id);
    `,
  },
  {
    version: '0010_agent_cockpit_project_order',
    sql: `
      -- User-controlled persistent project ordering for the top tab strip.
      -- Backfill assigns 0..n-1 matching the prior most-recent-active-first
      -- display so existing registries keep a stable initial order.
      ALTER TABLE agent_cockpit_projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
      UPDATE agent_cockpit_projects SET sort_order = (
        SELECT COUNT(*) FROM agent_cockpit_projects p2
         WHERE COALESCE(p2.last_active_at, p2.created_at)
                 > COALESCE(agent_cockpit_projects.last_active_at, agent_cockpit_projects.created_at)
            OR (COALESCE(p2.last_active_at, p2.created_at)
                 = COALESCE(agent_cockpit_projects.last_active_at, agent_cockpit_projects.created_at)
                AND p2.id < agent_cockpit_projects.id)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_cockpit_projects_sort_order
        ON agent_cockpit_projects (sort_order);
    `,
  },
  {
    version: '0011_agent_cockpit_run_command',
    sql: `
      -- Per-project run command for the Run panel. Nullable: absence means no
      -- command is configured yet. Existing rows backfill to NULL.
      ALTER TABLE agent_cockpit_projects ADD COLUMN run_command TEXT;
    `,
  },
  {
    version: '0012_agent_cockpit_note_anchor',
    sql: `
      -- Line-anchored notes (code-review-style comments). Both nullable: a NULL
      -- line keeps a project/file-level note as before; line + anchor_text make
      -- the note point at a specific 1-based file line, with a snapshot of that
      -- line's text so the UI can flag the note as outdated when the line drifts.
      ALTER TABLE agent_cockpit_notes ADD COLUMN line INTEGER;
      ALTER TABLE agent_cockpit_notes ADD COLUMN anchor_text TEXT;
    `,
  },
  {
    version: '0013_agent_cockpit_note_resolved',
    sql: `
      -- Resolved state for a note (the Notes panel's Open/Resolved filter).
      -- Nullable: NULL is open, an ISO time is when it was resolved. Existing
      -- rows backfill to NULL (open); an older build never reads the column
      -- (it selects every column and maps only the ones it knows).
      ALTER TABLE agent_cockpit_notes ADD COLUMN resolved_at TEXT;
    `,
  },
  {
    version: '0014_agent_cockpit_hosts',
    sql: `
      -- First-class hosts (docs/DESIGN.md "Hosts (persisted data)"). A host
      -- is derived from the projects that use it; this table only keeps what the
      -- projects cannot: a stable id per host identity (the SSH pool key: resolved
      -- user, host, port, identity file) and the user's name for it. A new table:
      -- agent_cockpit_projects is not changed, so an older build (which never reads
      -- this table) keeps working on the same profile. A NULL label is the default
      -- name (the alias or host name as typed). Rows are never deleted.
      CREATE TABLE IF NOT EXISTS agent_cockpit_hosts (
        id TEXT PRIMARY KEY,
        identity_key TEXT NOT NULL UNIQUE,
        label TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  // Projects as groups of windows (docs/DESIGN.md "Projects and windows (persisted data)").
  // Every migration from here on is create-only: it never alters, fills or deletes anything in an existing
  // table, and no new table has a foreign key to agent_cockpit_projects (an older build deleting a
  // project must not cascade into, or be refused by, the new rows). No CHECK on an enumerated column:
  // a newer build may store a value this one does not know, and the stores read it as unknown. A
  // verified backup of the profile is taken before 0015 is applied (store/backup.ts).
  {
    version: '0015_agent_cockpit_windows',
    sql: `
      -- The app's memory of a window (a tab): hosts only hold sessions. id is the agent id for an
      -- agent window, a UUID minted by main for a mux terminal window. host_id is 'local' or an
      -- agent_cockpit_hosts id; conn_json is the typed address a remote window was created under
      -- (NULL for local); directory is where it was created (never updated by cd); location_root is
      -- resolved later (NULL until then). closed_at marks a user close whose backend destroy was not
      -- confirmed. A row is removed only by a confirmed user close.
      CREATE TABLE IF NOT EXISTS agent_cockpit_windows (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        host_id TEXT NOT NULL,
        conn_json TEXT,
        directory TEXT NOT NULL,
        location_root TEXT,
        backend_ref TEXT,
        harness TEXT,
        title TEXT,
        sort_hint INTEGER,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_cockpit_windows_project ON agent_cockpit_windows (project_id);
      CREATE INDEX IF NOT EXISTS idx_agent_cockpit_windows_host ON agent_cockpit_windows (host_id);
    `,
  },
  {
    version: '0016_agent_cockpit_project_meta',
    sql: `
      -- What a project has beyond agent_cockpit_projects (which stays the one authoritative project
      -- table): its panel location (follow, pinned-home, or pinned to pin_host_id + pin_root), its
      -- active window, and, for a project with no window yet (homeless = 1, not in the old table),
      -- its label and order. A project with no row here has the default panel location.
      CREATE TABLE IF NOT EXISTS agent_cockpit_project_meta (
        project_id TEXT PRIMARY KEY,
        panel_mode TEXT,
        pin_host_id TEXT,
        pin_root TEXT,
        active_window_id TEXT,
        homeless INTEGER NOT NULL DEFAULT 0,
        label TEXT,
        sort_order INTEGER,
        adopted_at TEXT
      );
    `,
  },
  {
    version: '0017_agent_cockpit_note_locations',
    sql: `
      -- The location of a review note (hostId NUL root). A note with no row here belongs to its
      -- project's home location. agent_cockpit_notes is not altered; its ids are AUTOINCREMENT, so a
      -- row left behind by a note an older build removed can never attach to a new note.
      CREATE TABLE IF NOT EXISTS agent_cockpit_note_locations (
        note_id INTEGER PRIMARY KEY,
        location_key TEXT NOT NULL
      );
    `,
  },
  {
    version: '0018_agent_cockpit_model_meta',
    sql: `
      -- Flags and bookkeeping of the host/project model (the backup location, the compatibility
      -- shadow, later the first-run and mirror markers). Replaces config.json for every new flag:
      -- an older build's settings save drops keys it does not know.
      CREATE TABLE IF NOT EXISTS agent_cockpit_model_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: '0019_agent_cockpit_host_addresses',
    sql: `
      -- The typed address of a host added in the Hosts dialog ("Add host…",
      -- docs/DESIGN.md "Hosts (persisted data)"), so a host can be listed before any project uses it.
      -- host_id is an agent_cockpit_hosts id (no foreign key, as for every table from 0015 on). A host whose
      -- projects name its address needs no row; one with a row is listed even with no project. The row
      -- is written by Add host and kept in step by an address edit; agent_cockpit_hosts is not altered.
      CREATE TABLE IF NOT EXISTS agent_cockpit_host_addresses (
        host_id TEXT PRIMARY KEY,
        user_name TEXT NOT NULL,
        host_name TEXT NOT NULL,
        port INTEGER NOT NULL,
        identity_path TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: '0020_agent_cockpit_recent_folders',
    sql: `
      -- Folders a terminal or an agent session was started in, newest use kept, per profile and per host
      -- (docs/DESIGN.md "Folders (persisted data)"): the quick picks of the Host and Folder controls.
      -- host_id is 'local' or an agent_cockpit_hosts id (no foreign key, as for every table from 0015 on).
      -- Written only by this build and bounded per host; a row names a directory, nothing else.
      CREATE TABLE IF NOT EXISTS agent_cockpit_recent_folders (
        host_id TEXT NOT NULL,
        directory TEXT NOT NULL,
        used_at TEXT NOT NULL,
        PRIMARY KEY (host_id, directory)
      );
    `,
  },
  {
    version: '0021_agent_cockpit_terminal_folders',
    sql: `
      -- The folder a terminal pane on its project folder's host was created in, by the app's pane key
      -- (docs/DESIGN.md "Folders (persisted data)"). A window on another host keeps its folder in its window
      -- record; a window on the project folder's host has no record, so its folder is kept here. No foreign key.
      -- A row leaves when its window is closed or moved; an older build ignores the table.
      CREATE TABLE IF NOT EXISTS agent_cockpit_terminal_folders (
        project_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        pane_key TEXT NOT NULL,
        directory TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, host_id, pane_key)
      );
    `,
  },
  {
    version: '0022_agent_cockpit_prompt_history',
    sql: `
      -- The messages sent from an agent message box, per project (docs/DESIGN.md "Sent-message history (persisted
      -- data)"): what Up and Ctrl+R recall. project_id is an agent_cockpit_projects id or a name-only project's id
      -- (no foreign key, as for every table from 0015 on); its rows are deleted in code with the project. One row per
      -- distinct text, seq orders them (a repeat takes a new seq). Bounded per project; the user can clear it.
      -- Written only by this build; an older build ignores the table.
      CREATE TABLE IF NOT EXISTS agent_cockpit_prompt_history (
        project_id TEXT NOT NULL,
        text TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY (project_id, text)
      );
    `,
  },
  {
    version: '0023_agent_cockpit_named_agent_windows',
    sql: `
      -- Named homes never appear as ordinary windows in an older app.
      CREATE TABLE IF NOT EXISTS agent_cockpit_named_agent_windows (
        agent_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        facts_json TEXT NOT NULL
      );
    `,
  },
];

/** The first step-4 migration: a verified backup is taken before it is applied (store/backup.ts). */
export const STEP4_FIRST_MIGRATION = '0015_agent_cockpit_windows';

/**
 * The step-4 migrations and every create-only one after them (asserted by a static test). `0019` (host addresses,
 * package H5), `0020`/`0021` (recent folders, a terminal's folder) and `0022` (sent-message history) follow the same
 * rules, so they are listed here and checked with them.
 */
export const STEP4_MIGRATIONS = [
  STEP4_FIRST_MIGRATION,
  '0016_agent_cockpit_project_meta',
  '0017_agent_cockpit_note_locations',
  '0018_agent_cockpit_model_meta',
  '0019_agent_cockpit_host_addresses',
  '0020_agent_cockpit_recent_folders',
  '0021_agent_cockpit_terminal_folders',
  '0022_agent_cockpit_prompt_history',
  '0023_agent_cockpit_named_agent_windows',
] as const;
