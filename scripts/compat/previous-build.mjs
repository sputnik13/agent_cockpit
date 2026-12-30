#!/usr/bin/env node
// Previous-build compatibility harness for the step-4 persisted model (T15 without Electron; docs/DESIGN.md
// "Projects and windows (persisted data)"). `npm run test:compat`.
//
//   1. Synthetic profiles at three schema vintages, each built from an older commit's own migration list
//      (scripts/fixtures/make-profile.mjs).
//   2. The current build starts on a copy of each (real getDb: backup + migrations), T14 is asserted, and it
//      uses its new tables (electron/main/store/step4Migration.test.ts, COMPAT_PHASE=migrate).
//   3. For each older build: its electron/main and src/shared are exported (git archive, no checkout, no
//      worktree) under tmp/compat/work/, and ITS OWN store, config and resume code runs on a copy of each
//      migrated profile (scripts/compat/oldBuild.compat.ts): list, rename, reorder, add, remove, edit a
//      connection, set a run command, note create/edit/delete, a settings save, a resume-file open (its
//      prune) and a tab close. A build that has panel locations also reports how it shows the fixture's
//      panel pin on a host other than its project folder's (its own stored setting and `shownLocationOf`):
//      the reopen phase asserts it showed the project folder and left the pin stored.
//   4. The current build starts again on that copy and asserts plan section 2.2 row by row
//      (COMPAT_PHASE=reopen). It also reads the agent permission defaults the fixture stored (Ask, chosen
//      values, a file without agy) after that older build's settings save: each harness reads as what the
//      file still stores or as Ask, never as an auto mode (no fixture stores one). It then runs the one-time
//      conversion on that file with its marker in the profile's database: only a harness whose earlier
//      default (Ask) is still stored becomes Auto, one the older build dropped stays Ask, any other stored
//      value stays, and a second run does nothing (docs/DESIGN.md "Agent permission defaults (persisted
//      data)"). The one-time notice over the same database is then due exactly when something was converted.
//      The new build's record of each harness session's level (agent-session-permissions.json) is written
//      before the older build runs: the older build leaves it byte for byte and the new build reads it back.
//      So does its record of each agent id's effort (agent-efforts.json).
//      An agent the new build started for a local project on ANOTHER host (window record on that host,
//      entry under that host in agent-windows.json, never in agent-pane-resume.json) is part of every
//      profile: each older build lists it under no project and its files gain no entry of it; a build that
//      reads the version-2 file runs its own store over a copy of the profile (lists it under no project,
//      keeps the entry and the record while rewriting the file), and the new build then finds the tab on
//      that host again (docs/ARCHITECTURE.md "Agents on Any Host").
//      A native grok agent tab the new build opened on its project folder's host is part of every profile too
//      (window record and tab-memory entries with harness `grok`, a `{ grokLevel }` permission record, the model
//      pick in grok-session-choices.json): an older build that does not know grok lists it under no project and
//      removes its entry only from the older builds' file; the new build still has the tab, and its own files
//      read back.
//   5. A summary; an older build's settings-save key loss is printed as a KNOWN PRE-EXISTING RISK, not a pass.
//
// Touches only tmp/compat/work. Never reads a real profile, never launches Electron, never rebuilds a native
// module: when better-sqlite3 in node_modules is not built for this Node, it stops with the reason.
//
// usage: node scripts/compat/previous-build.mjs [older-commit ...]
//   COMPAT_KEEP_TREES=1 keeps each older build's exported sources (by default removed after a passing build).
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeProfile } from '../fixtures/make-profile.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const WORK = join(REPO, 'tmp', 'compat', 'work');
const CONFIG = join(HERE, 'vitest.compat.config.mts');
const VITEST = join(REPO, 'node_modules', '.bin', 'vitest');

/** Fixture vintages: the last migration an older build had, and a commit whose migration list ends there. */
const FIXTURES = [
  { vintage: '0009', commit: '0c25a809e50fc34910814c4e00f336bd37cd00d9', variant: 0 },
  { vintage: '0013', commit: '1844cc474e612788b6f497e40e51cb4a66572bea', variant: 1 },
  { vintage: '0014', commit: '0db25b6a414c5106510356d060ecfb70446b7321', variant: 2 },
];

/** Older builds whose own code runs on the migrated profiles. */
const OLD_BUILDS = [
  { commit: '39b29b01cfb516f93cf17480110c32ebbe4da233', why: 'the latest release (schema 0019)' },
  { commit: '65d172e981db4e087ba75157bf046d7092fa48fd', why: 'the release before the latest' },
  { commit: '0db25b6a414c5106510356d060ecfb70446b7321', why: 'the build before step 4 (schema 0014)' },
  { commit: '1844cc474e612788b6f497e40e51cb4a66572bea', why: 'the build before hosts (schema 0013)' },
  { commit: '84f8bfd7805fc07c0c3dbba5381546c19da51546', why: 'resume facts before tab memory and Pi (schema 0012)' },
  { commit: '97efa235fc85f7155cce403eca136046117dd1e4', why: 'before resume facts; whole-object settings save (schema 0012)' },
];

function fail(message, code = 2) {
  console.error(`\ncompat: ${message}`);
  process.exit(code);
}

function checkNativeModule() {
  const probe = spawnSync(process.execPath, ['-e', "new (require('better-sqlite3'))(':memory:').close()"], {
    cwd: REPO,
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    fail(
      `better-sqlite3 in node_modules does not load under this Node (ABI ${process.versions.modules}).\n` +
        'It is most likely built for Electron (after `npm run native:rebuild` or a package build).\n' +
        'This harness never rebuilds it in place (that would break the Electron build in this tree).\n' +
        'Run it from a tree whose node_modules is built for Node (a fresh `npm ci`), or rebuild a scratch\n' +
        'copy of the module for Node. Loader said:\n' +
        (probe.stderr || probe.stdout).trim().split('\n').slice(0, 4).join('\n'),
    );
  }
}

function checkCommit(commit) {
  const r = spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${commit}^{commit}`]);
  if (r.status !== 0) fail(`commit ${commit} is not in this repository (a shallow clone?)`);
  return execFileSync('git', ['-C', REPO, 'rev-parse', '--short', commit], { encoding: 'utf8' }).trim();
}

function vitest(root, spec, env) {
  const r = spawnSync(VITEST, ['run', '--config', CONFIG, '--reporter=dot'], {
    cwd: REPO,
    stdio: 'inherit',
    env: { ...process.env, TMUX: '', TMUX_PANE: '', COMPAT_ROOT: root, COMPAT_SPEC: spec, ...env },
  });
  return r.status === 0;
}

/** Export an older commit's main-process and shared sources (no checkout, no worktree, no git state change). */
function exportTree(commit, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const tar = execFileSync('git', ['-C', REPO, 'archive', '--format=tar', commit, 'electron/main', 'src/shared'], {
    maxBuffer: 512 * 1024 * 1024,
  });
  execFileSync('tar', ['-x', '-C', dest], { input: tar });
  mkdirSync(join(dest, 'electron', 'main', '__compat__'), { recursive: true });
  copyFileSync(join(HERE, 'oldBuild.compat.ts'), join(dest, 'electron', 'main', '__compat__', 'oldBuild.compat.ts'));
}

function resumeChanges(before, after) {
  if (!before || !after || typeof after !== 'object') return ['(file absent)'];
  const out = [];
  for (const [prof, projects] of Object.entries(before.profiles ?? {})) {
    const ap = after.profiles?.[prof];
    if (!ap) {
      out.push(`profile ${prof.slice(0, 6)}: dropped`);
      continue;
    }
    for (const [pid, agents] of Object.entries(projects)) {
      if (!ap[pid]) {
        out.push(`${pid}: removed (${Object.keys(agents).length} entries)`);
        continue;
      }
      for (const [aid, facts] of Object.entries(agents)) {
        const af = ap[pid][aid];
        if (!af) {
          out.push(`${pid}/${aid} (${facts.harness}): entry removed`);
          continue;
        }
        const lost = Object.keys(facts).filter((k) => !(k in af) && facts[k] !== null);
        if (lost.length) out.push(`${pid}/${aid}: fields stripped [${lost.join(', ')}]`);
      }
    }
  }
  return out.length ? out : ['no change'];
}

async function main() {
  const requested = process.argv.slice(2);
  const oldBuilds = requested.length ? requested.map((commit) => ({ commit, why: 'requested' })) : OLD_BUILDS;

  console.log(`== 0. better-sqlite3 under this Node (ABI ${process.versions.modules})`);
  checkNativeModule();
  for (const f of FIXTURES) checkCommit(f.commit);
  for (const b of oldBuilds) b.short = checkCommit(b.commit);

  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });

  console.log('== 1. synthetic profiles at three schema vintages (each from an older commit)');
  for (const f of FIXTURES) {
    const m = await makeProfile(f.commit, f.vintage, f.variant, join(WORK, 'fixtures', `v${f.vintage}`));
    console.log(`   v${f.vintage}: ${m.migrations.length} migrations from ${f.commit.slice(0, 7)}, ${m.variant.name}`);
  }

  console.log('== 2. current build: backup + migrations on a copy of each (T14), then it uses its new tables');
  const results = [];
  const migrated = vitest(REPO, 'electron/main/store/step4Migration.test.ts', { COMPAT_PHASE: 'migrate', COMPAT_WORK: WORK });
  if (!migrated) fail('the current build failed on the fixtures (see above); older builds not run', 1);

  for (const b of oldBuilds) {
    const tree = join(WORK, `old-${b.short}`);
    const run = join(WORK, 'runs', b.short);
    console.log(`== 3. older build ${b.short} (${b.why}): its own store, config and resume code on copies`);
    exportTree(b.commit, tree);
    rmSync(run, { recursive: true, force: true });
    cpSync(join(WORK, 'migrated'), run, { recursive: true });
    const oldOk = vitest(tree, 'electron/main/__compat__/oldBuild.compat.ts', { COMPAT_RUN: run, COMPAT_TAG: b.short });
    console.log(`== 4. current build starts again on the copies ${b.short} used: plan 2.2 row by row`);
    const reopenOk = oldOk && vitest(REPO, 'electron/main/store/step4Migration.test.ts', {
      COMPAT_PHASE: 'reopen',
      COMPAT_WORK: WORK,
      COMPAT_RUN: run,
    });
    results.push({ ...b, run, oldOk, reopenOk });
    // The exported sources are kept only when that build failed (or COMPAT_KEEP_TREES=1): they are an older
    // build's code under the repository, which the repository's lint would otherwise scan.
    if (oldOk && reopenOk && process.env.COMPAT_KEEP_TREES !== '1') rmSync(tree, { recursive: true, force: true });
  }

  console.log('\n== 5. summary');
  const summary = [];
  for (const r of results) {
    console.log(`\n### older build ${r.short} (${r.why}): older-build checks ${r.oldOk ? 'PASS' : 'FAIL'}, 2.2 reopen ${r.reopenOk ? 'PASS' : 'FAIL'}`);
    for (const f of FIXTURES) {
      const file = join(r.run, `v${f.vintage}`, 'old-build.json');
      if (!existsSync(file)) {
        console.log(`  v${f.vintage}: no observation (the older build's run stopped)`);
        continue;
      }
      const o = JSON.parse(readFileSync(file, 'utf8'));
      const risk = o.config.droppedKeys.length || o.config.changed.length;
      console.log(
        `  v${f.vintage}: listed ${o.listed.length} projects; ops [${o.done.join(', ')}]; ` +
          `new tables untouched=${o.newTablesUntouched}; schema changed by its open=${o.startup.schemaChangedByOpen}`,
      );
      if (typeof o.resume === 'string') console.log(`    resume file: ${o.resume}`);
      else for (const line of resumeChanges(o.resume.before, o.resume.afterTabClose)) console.log(`    resume file after its open and a tab close: ${line}`);
      // An agent the new build started for a local project on another host (`AWAY` in the two test files).
      const away = o.resume && typeof o.resume === 'object' && o.resume.tabs ? Object.values(o.resume.tabs).flat().includes('agent-x1') : null;
      console.log(`    agent on another host: ${away === null ? 'this build lists no tabs' : `listed by its resume file store=${away}`}` + (o.v2Reader ? `; its version-2 store (on a copy) lists it=${Object.values(o.v2Reader.tabs).flat().includes('agent-x1')}, reads it through the project=${o.v2Reader.awayGet !== null}, keeps the entry=${o.v2Reader.entry !== null}, keeps the record=${o.v2Reader.record !== null}, in the older builds' file=${o.v2Reader.inOldFile.length > 0}` : ''));
      if (risk) {
        console.log(
          `    KNOWN PRE-EXISTING RISK (not a pass): its settings save (${o.configApi}) dropped ${JSON.stringify(o.config.droppedKeys)}` +
            (o.config.changed.length ? ` and changed ${JSON.stringify(o.config.changed.map((c) => c.key))}` : '') +
            '; step 4 stores nothing in config.json',
        );
      }
      summary.push({ build: r.short, vintage: f.vintage, ...o, resume: undefined });
    }
  }
  writeFileSync(join(WORK, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  const ok = results.every((r) => r.oldOk && r.reopenOk);
  console.log(`\ncompat: ${ok ? 'PASS' : 'FAIL'} (${results.length} older builds x ${FIXTURES.length} vintages); details in ${WORK}`);
  process.exit(ok ? 0 : 1);
}

await main();
