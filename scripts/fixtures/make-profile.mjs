#!/usr/bin/env node
// Build a synthetic profile directory as an older build at a schema vintage left it (docs/DESIGN.md
// "Projects and windows (persisted data)"): the migration list is read from <commit> with
// `git show`, the data is the shared fixture (electron/main/store/testing/step4Fixture.ts). Placeholder
// data only; never reads or writes a real profile.
//
// usage: node scripts/fixtures/make-profile.mjs <commit> <vintage 0009|0013|0014> <variant 0|1|2> <outDir>
//   writes <outDir>/Agent Cockpit/{store.db,config.json,...} and <outDir>/manifest.json
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROFILE = 'Agent Cockpit';

export async function makeProfile(commit, vintage, variantIndex, outDir) {
  const require = createRequire(join(REPO, 'package.json'));
  const Database = require('better-sqlite3');
  // TypeScript modules are imported through Node's type stripping from scratch `.mts` copies (an explicit
  // ES module: the package has no "type").
  const scratch = join(resolve(outDir), '.modules');
  mkdirSync(scratch, { recursive: true });
  const fixtureFile = join(scratch, 'step4Fixture.mts');
  copyFileSync(join(REPO, 'electron/main/store/testing/step4Fixture.ts'), fixtureFile);
  const fixture = await import(pathToFileURL(fixtureFile).href);
  const variant = fixture.CONFIG_VARIANTS[variantIndex];
  if (!variant) throw new Error(`no settings variant ${variantIndex}`);

  // The older commit's migration list.
  const source = execFileSync('git', ['-C', REPO, 'show', `${commit}:electron/main/store/migrations.ts`], {
    encoding: 'utf8',
  });
  const file = join(scratch, `migrations-${commit.replace(/[^A-Za-z0-9]/g, '_')}.mts`);
  writeFileSync(file, source);
  const { migrations } = await import(pathToFileURL(file).href);

  const manifest = fixture.writeStep4Fixture(join(outDir, PROFILE), {
    migrations,
    vintage,
    variant,
    localBase: join(outDir, 'work'),
    openDatabase: (f) => new Database(f),
  });
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ ...manifest, commit }, null, 2) + '\n');
  return manifest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [commit, vintage, variant, outDir] = process.argv.slice(2);
  if (!commit || !vintage || variant === undefined || !outDir) {
    console.error('usage: make-profile.mjs <commit> <vintage 0009|0013|0014> <variant 0|1|2> <outDir>');
    process.exit(64);
  }
  const m = await makeProfile(commit, vintage, Number(variant), outDir);
  console.log(`fixture v${vintage} from ${commit}: ${m.migrations.length} migrations, ${m.projects.length} projects -> ${outDir}`);
}
