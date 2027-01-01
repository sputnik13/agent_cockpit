// Previous-build compatibility harness, the OLDER build's half (T15 without Electron; plan section 2.6
// layer 3 of the step-4 work). scripts/compat/previous-build.mjs copies this file into an older commit's
// exported tree at electron/main/__compat__/, so the relative imports below are THAT commit's own store,
// config and resume code. It runs against copies of profiles the current build migrated and used, performs
// what a user does in the older build, and writes what happened to <run>/v<vintage>/old-build.json. The
// current build's `reopen` phase then asserts the 2.2 table against it.
//
// Self-contained on purpose: no import from the current tree (only node built-ins, vitest, better-sqlite3).
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ profile: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.profile, getVersion: () => 'older-build' }, shell: {} }));

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

type DB = Database.Database;
type Fn = (...a: unknown[]) => unknown;

const RUN = process.env.COMPAT_RUN ?? '';
const TAG = process.env.COMPAT_TAG ?? '';
const MAIN = resolve(__dirname, '..');
const VINTAGES = ['0009', '0013', '0014'];
const NEW_TABLES = [
  'agent_cockpit_windows',
  'agent_cockpit_project_meta',
  'agent_cockpit_note_locations',
  'agent_cockpit_model_meta',
  'agent_cockpit_host_addresses',
  'agent_cockpit_named_agent_windows',
];
/** Must match OLD_OPS in electron/main/store/step4Migration.test.ts. */
const OPS = {
  renamed: { id: 'p-remote-3', label: 'api-renamed' },
  connectionEdited: { id: 'p-remote-1', connection: { kind: 'remote', host: 'box2', user: 'u', port: 22, remotePath: '/srv/app' } },
  runCommand: { id: 'p-local-2', command: 'echo hi' },
  order: ['p-remote-1', 'p-local-1', 'p-local-2', 'p-local-3', 'p-remote-2', 'p-remote-3', 'p-remote-5', 'p-remote-6', 'p-remote-4'],
  removed: 'p-remote-4',
  active: 'p-local-1',
  noteEdited: 1,
  noteDeleted: 4,
};

/**
 * An agent the new build started for a LOCAL project on another host, and the stand-in host ids of the fixture
 * (must match AWAY and `hostIdOf` in electron/main/store/step4Migration.test.ts).
 */
const AWAY = { projectId: 'p-local-1', agentId: 'agent-x1', hostId: 'h-build' };
/**
 * A native grok tab the new build opened on its project folder's host (must match GROK in
 * electron/main/store/step4Migration.test.ts).
 */
const GROK = { projectId: 'p-local-1', agentId: 'agent-g1' };
/** A tab the version-2 reader opens itself for the same project, so that it rewrites both files. */
const V2_WRITE = { agentId: 'agent-v2w', sessionId: 'sess-v2w0-aaaa' };
type Conn = { kind: 'local' } | { kind: 'remote'; user: string; host: string; port: number };
const hostIdOf = (c: Conn): string => (c.kind === 'local' ? 'local' : `h:${c.user}@${c.host}:${c.port}`);

const sha = (file: string): string | null => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);
const readJson = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
const keysOf = (v: unknown): string[] => (v && typeof v === 'object' ? Object.keys(v as object) : []);

function objects(db: DB): Record<string, string | null> {
  const rows = db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
    .all() as Array<{ type: string; name: string; sql: string | null }>;
  return Object.fromEntries(rows.map((r) => [`${r.type}:${r.name}`, r.sql]));
}

function dumpTables(db: DB, tables: string[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of tables) out[t] = db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all();
  return out;
}

/** Import a module of this older tree only when it exists at this commit. */
async function optional<T>(rel: string): Promise<T | null> {
  const file = join(MAIN, `${rel}.ts`);
  return existsSync(file) ? ((await import(/* @vite-ignore */ file)) as T) : null;
}

for (const vintage of VINTAGES) {
  it(`older build ${TAG} on the migrated v${vintage} profile`, async () => {
    vi.resetModules(); // a fresh store singleton and settings cache per profile
    const base = join(RUN, `v${vintage}`);
    const DIR = join(base, 'Agent Cockpit');
    state.profile = DIR;
    const manifest = readJson(join(base, 'manifest.json')) as { projects: Array<{ id: string }>; profileA: string };
    const obs: Record<string, unknown> = { tag: TAG, vintage };
    const raw = new Database(join(DIR, 'store.db'), { fileMustExist: true });
    const pre = { objects: objects(raw), newTables: dumpTables(raw, NEW_TABLES) };
    raw.close();
    const resumePath = join(DIR, 'agent-pane-resume.json');
    const configPath = join(DIR, 'config.json');
    const untouched = ['agent-permissions.json', 'localstorage.json'];
    const shas0 = Object.fromEntries(untouched.map((f) => [f, sha(join(DIR, f))]));
    const config0 = readJson(configPath) as Record<string, unknown>;

    // ---- start-up: getDb (this build's migration list) and the start-up relabel ----
    const sqlite = (await import(/* @vite-ignore */ join(MAIN, 'store/sqlite.ts'))) as { getDb: () => DB; closeDb: () => void };
    const schema = await optional<{ migrations: Array<{ version: string }> }>('store/migrations');
    obs.knowsPromptHistory = schema?.migrations.some(({ version }) => version === '0022_agent_cockpit_prompt_history') ?? false;
    const P = (await import(/* @vite-ignore */ join(MAIN, 'store/projects.ts'))) as Record<string, Fn>;
    const listOn = P.listProjectsOn as (db: DB) => Array<{ id: string; label: string; runCommand?: string | null }>;
    const db = sqlite.getDb();
    obs.startup = {
      migrationsRecorded: (db.prepare('SELECT version FROM migrations ORDER BY version').all() as Array<{ version: string }>).map((r) => r.version),
      schemaChangedByOpen: JSON.stringify(objects(db)) !== JSON.stringify(pre.objects),
      relabeled: typeof P.relabelRemoteProjectsOn === 'function' ? P.relabelRemoteProjectsOn(db) : 'n/a',
    };
    const listed = listOn(db).map((p) => p.id);
    obs.listed = listed;

    // ---- whether this build knows grok as a harness id (the new build's grok tab is judged by it) ----
    const sharedTypes = join(MAIN, '..', '..', 'src', 'shared', 'agent', 'types.ts');
    const T = existsSync(sharedTypes) ? ((await import(/* @vite-ignore */ sharedTypes)) as { HARNESS_IDS?: readonly string[] }) : null;
    const knowsGrok = Array.isArray(T?.HARNESS_IDS) && T.HARNESS_IDS.includes('grok');
    obs.grok = { knows: knowsGrok };

    // ---- a panel pin on another host, as this build shows it ----
    // The current build stored p-local-2's panels pinned to a location on a host other than its folder's (must
    // match the fixture in electron/main/store/step4Migration.test.ts). A build that has panel locations reads the
    // setting with its own store code and shows what its own `shownLocationOf` answers, with no window and with a
    // window at that very location; a build without them shows the project folder by construction.
    const PM = await optional<Record<string, Fn>>('store/projectMeta');
    const sharedPanel = join(MAIN, '..', '..', 'src', 'shared', 'hostProject', 'panelLocation.ts');
    const PL = existsSync(sharedPanel) ? ((await import(/* @vite-ignore */ sharedPanel)) as Record<string, Fn>) : null;
    if (PM?.getProjectMetaOn && PL?.shownLocationOf) {
      const row = (listOn(db) as Array<{ id: string; connection?: { kind: string; rootPath?: string } }>).find((p) => p.id === 'p-local-2');
      const home = { hostId: 'local', root: row?.connection?.rootPath ?? '' };
      const stored = (PM.getProjectMetaOn(db, 'p-local-2') as { panelLocation: unknown } | null)?.panelLocation ?? null;
      obs.panelPin = {
        stored,
        home,
        shown: stored ? PL.shownLocationOf(stored, home, null) : null,
        shownWithWindowThere: stored ? PL.shownLocationOf(stored, home, { hostId: 'h-build', root: '/home/dev/svc' }) : null,
      };
    } else {
      obs.panelPin = 'no panel locations at this commit';
    }

    // ---- the resume file as this build's start-up opens it (its prune), then a tab close ----
    const RF = await optional<{ fileResumeFacts: (...a: unknown[]) => Record<string, Fn> }>('agent/resumeFacts');
    if (RF) {
      const resume0 = readJson(resumePath);
      const store = RF.fileResumeFacts(() => resumePath, () => manifest.profileA, {
        projects: () => listOn(db).map((p) => p.id),
        warn: () => undefined,
      });
      store.agents!('p-local-1');
      const afterOpen = readJson(resumePath);
      // The tabs this build would restore per project (null before tab memory existed at this commit).
      const tabs =
        typeof store.tabs === 'function'
          ? Object.fromEntries(
              listOn(db).map((p) => [p.id, (store.tabs!(p.id) as Array<{ agentId: string }>).map((t) => t.agentId).sort()]),
            )
          : null;
      // A fact update on tabs the new build opened (must match FRESH in electron/main/store/step4Migration.test.ts):
      // the first turn of its Claude tab, and the thread id of its Codex tab.
      const agentFacts: string[] = [];
      const fresh = store.get!('p-local-1', 'agent-n2') as { cwd: string } | null;
      if (typeof store.noteTurn === 'function' && store.get!('p-local-1', 'agent-n1')) {
        store.noteTurn('p-local-1', 'agent-n1');
        agentFacts.push('noteTurn');
      }
      if (typeof store.record === 'function' && fresh) {
        store.record('p-local-1', 'agent-n2', { harness: 'codex', cwd: fresh.cwd, sessionId: 'thr-0000n2x' });
        agentFacts.push('record');
      }
      obs.agentFacts = agentFacts;
      store.forget!('p-remote-1', 'agent-a4');
      obs.resume = { before: resume0, afterOpen, afterTabClose: readJson(resumePath), tabs };
    } else {
      obs.resume = 'no resumeFacts module at this commit';
    }

    // ---- project and note edits ----
    const done: string[] = [];
    const added = (P.addProjectOn as (db: DB, i: unknown) => { id: string })(db, {
      label: 'added-by-old',
      connection: { kind: 'local', rootPath: '/work/new' },
    });
    obs.added = added.id;
    if (P.updateProjectOn) {
      P.updateProjectOn(db, OPS.renamed.id, { label: OPS.renamed.label });
      done.push('renamed');
      P.updateProjectOn(db, OPS.connectionEdited.id, { connection: OPS.connectionEdited.connection });
      done.push('connectionEdited');
    }
    if (P.setProjectRunCommandOn) {
      P.setProjectRunCommandOn(db, OPS.runCommand.id, OPS.runCommand.command);
      done.push('runCommand');
    }
    if (P.reorderProjectsOn) {
      P.reorderProjectsOn(db, [...OPS.order, added.id]);
      done.push('reordered');
    }
    (P.removeProjectOn as (db: DB, id: string) => void)(db, OPS.removed);
    done.push('removed');
    (P.setActiveProjectIdOn as (db: DB, id: string) => void)(db, OPS.active);
    obs.noteCreated = null;
    const N = await optional<Record<string, Fn>>('store/notes');
    if (N?.createNoteOn && N.deleteNoteOn && N.updateNoteOn) {
      const created = N.createNoteOn(db, { projectId: 'p-local-1', targetKind: 'file', targetId: 'b.ts', body: 'by old' }) as { id: number };
      const scratch = N.createNoteOn(db, { projectId: 'p-local-1', targetKind: 'file', targetId: 'c.ts', body: 'scratch' }) as { id: number };
      N.deleteNoteOn(db, scratch.id);
      N.updateNoteOn(db, OPS.noteEdited, 'edited by old');
      N.deleteNoteOn(db, OPS.noteDeleted);
      obs.noteCreated = created.id;
      done.push('notes');
    }
    obs.done = done;
    obs.listAfterOps = listOn(db).map((p) => ({ id: p.id, label: p.label, run: p.runCommand ?? null }));
    obs.newTablesUntouched = JSON.stringify(dumpTables(db, NEW_TABLES)) === JSON.stringify(pre.newTables);
    obs.schemaObjectsAddedByOld = Object.keys(objects(db)).filter((k) => !(k in pre.objects));

    // ---- a settings save ----
    const C = (await import(/* @vite-ignore */ join(MAIN, 'config.ts'))) as Record<string, unknown>;
    if (typeof C.ConfigStore === 'function') {
      const Store = C.ConfigStore as new (o: unknown) => { save: (p: unknown) => unknown };
      new Store({ path: () => configPath, profileDir: () => DIR }).save({ fontSize: 15 });
      obs.configApi = 'ConfigStore.save';
    } else {
      (C.loadSettings as () => unknown)();
      (C.saveSettings as (p: unknown) => unknown)({ fontSize: 15 });
      obs.configApi = 'saveSettings (whole cached object)';
    }
    const config1 = readJson(configPath) as Record<string, unknown>;
    obs.config = {
      droppedKeys: keysOf(config0).filter((k) => !(k in config1)),
      changed: keysOf(config0)
        .filter((k) => k in config1 && k !== 'fontSize' && JSON.stringify(config0[k]) !== JSON.stringify(config1[k]))
        .map((k) => ({ key: k, before: config0[k], after: config1[k] })),
    };

    sqlite.closeDb();

    // ---- a build that READS the version-2 agent tab memory: its own store over a copy of this profile ----
    // The copy keeps the profile above as the builds without that store leave it (the reopen phase compares the new
    // tables of the profile itself; this store writes its mirror mark there).
    const WF = await optional<{ agentWindowFacts: (o: unknown) => Record<string, Fn> }>('agent/agentWindowFacts');
    if (WF) {
      const copy = join(base, 'v2-reader');
      mkdirSync(copy, { recursive: true });
      for (const f of ['store.db', 'store.db-wal', 'store.db-shm', 'agent-windows.json', 'agent-pane-resume.json']) {
        if (existsSync(join(DIR, f))) copyFileSync(join(DIR, f), join(copy, f));
      }
      const WR = (await import(/* @vite-ignore */ join(MAIN, 'agent/windowRegistry.ts'))) as {
        WindowRegistry: new (o: unknown) => unknown;
        agentWindowInfo?: (r: unknown) => { harness?: unknown };
      };
      const AH = (await import(/* @vite-ignore */ join(MAIN, 'agent/agentHome.ts'))) as { typedAddress: (c: unknown) => unknown };
      const MM = (await import(/* @vite-ignore */ join(MAIN, 'store/modelMeta.ts'))) as {
        MODEL_META_KEYS: { agentResumeMirror: string };
        getModelMetaOn: (db: DB, key: string) => string | null;
        setModelMetaOn: (db: DB, key: string, value: string) => void;
      };
      const cdb = new Database(join(copy, 'store.db'), { fileMustExist: true });
      const projects = new Map((listOn(cdb) as unknown as Array<{ id: string; connection: Conn }>).map((p) => [p.id, p]));
      const v2Path = join(copy, 'agent-windows.json');
      const v1Path = join(copy, 'agent-pane-resume.json');
      // Wired as this build's own agent/index.ts wires it (and as its own step4Migration.test.ts does).
      const store = WF.agentWindowFacts({
        path: () => v2Path,
        legacyPath: () => v1Path,
        profileHash: () => manifest.profileA,
        homeOf: (id: string) => {
          const p = projects.get(id);
          if (!p) return null;
          return { hostId: hostIdOf(p.connection), conn: p.connection.kind === 'local' ? null : AH.typedAddress(p.connection) };
        },
        windows: new WR.WindowRegistry({ db: () => cdb, warn: () => undefined }),
        mirrorMark: {
          get: () => MM.getModelMetaOn(cdb, MM.MODEL_META_KEYS.agentResumeMirror),
          set: (h: string) => MM.setModelMetaOn(cdb, MM.MODEL_META_KEYS.agentResumeMirror, h),
        },
        warn: () => undefined,
      });
      store.open!();
      // What its restore pass would start per project, and what its Restart would start from.
      const tabs = Object.fromEntries(
        [...projects.keys()].map((id) => [id, (store.tabs!(id) as Array<{ agentId: string }>).map((t) => t.agentId).sort()]),
      );
      const awayGet = store.get!(AWAY.projectId, AWAY.agentId) ?? null;
      // A write of its own for the same project: the whole version-2 file is rewritten and the project is mirrored.
      const cwd = (store.get!(AWAY.projectId, 'agent-n1') as { cwd: string } | null)?.cwd ?? '/work';
      store.openTab!(AWAY.projectId, V2_WRITE.agentId, { harness: 'claude', cwd, sessionId: V2_WRITE.sessionId, title: 'By the version-2 reader' });
      const v2 = readJson(v2Path) as { profiles: Record<string, Record<string, Record<string, Record<string, unknown>>>> };
      const v1 = readJson(v1Path) as { profiles?: Record<string, Record<string, Record<string, unknown>>> } | null;
      const inOldFile: string[] = [];
      for (const [profile, section] of Object.entries(v1?.profiles ?? {})) {
        for (const [projectId, agents] of Object.entries(section ?? {})) if (agents && AWAY.agentId in agents) inOldFile.push(`${profile}/${projectId}`);
      }
      obs.v2Reader = {
        tabs,
        awayGet,
        entry: v2.profiles[manifest.profileA]?.[AWAY.hostId]?.[AWAY.agentId] ?? null,
        inOldFile,
        record: cdb.prepare('SELECT * FROM agent_cockpit_windows WHERE id = ?').get(AWAY.agentId) ?? null,
        wrote:
          v2.profiles[manifest.profileA]?.['local']?.[V2_WRITE.agentId]?.['sessionId'] === V2_WRITE.sessionId &&
          v1?.profiles?.[manifest.profileA]?.[AWAY.projectId]?.[V2_WRITE.agentId] !== undefined,
        // The new build's native grok tab, after this build's open and its rewrite of the file.
        grok: (() => {
          const record = cdb.prepare('SELECT * FROM agent_cockpit_windows WHERE id = ?').get(GROK.agentId) ?? null;
          const registry = new WR.WindowRegistry({ db: () => cdb, warn: () => undefined }) as { get?: (id: string) => unknown };
          const row = typeof registry.get === 'function' ? registry.get(GROK.agentId) : null;
          return {
            knows: knowsGrok,
            listed: Object.values(tabs).flat().includes(GROK.agentId),
            entry: v2.profiles[manifest.profileA]?.['local']?.[GROK.agentId] ?? null,
            record,
            info: row && typeof WR.agentWindowInfo === 'function' ? WR.agentWindowInfo(row) : null,
          };
        })(),
      };
      cdb.close();
    }

    obs.otherFilesUntouched = Object.fromEntries(untouched.map((f) => [f, sha(join(DIR, f)) === shas0[f]]));
    writeFileSync(join(base, 'old-build.json'), JSON.stringify(obs, null, 2) + '\n');

    // What holds for every older build (the rest is judged by the current build's reopen phase).
    expect([...listed].sort()).toEqual(manifest.projects.map((p) => p.id).sort());
    expect(obs.newTablesUntouched).toBe(true);
    expect(obs.schemaObjectsAddedByOld).toEqual([]);
    expect((obs.startup as { schemaChangedByOpen: boolean }).schemaChangedByOpen).toBe(false);
  });
}
