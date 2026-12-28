// End-to-end verification of Explorer root browsing + the shared worktree
// dropdown labels. Boots the built app against the demo fixture and asserts:
// the worktree dropdown labels the workspace as "<dir> - <branch>" and offers an
// Explorer-only "Root (/)" entry; selecting Root lists the filesystem root; and
// the Changes panel is NOT affected (root is Explorer-local).
//
// Run: node scripts/screenshots/verify-explorer-root.mjs

import { basename } from 'node:path';
import { generateFixture, FIXTURE_DIR } from './fixture.mjs';
import { createRecorder, createRun, launchApp, addProject, closeApp, cleanup, sleep } from './driver.mjs';

const RUN = createRun('vexp');

async function main() {
  generateFixture();
  const workspaceLabel = `${basename(FIXTURE_DIR)} - main`;

  const { app, win } = await launchApp(RUN, { timeout: 15000 });

  await addProject(win, { label: 'Demo', connection: { kind: 'local', rootPath: FIXTURE_DIR } });

  const { results, record } = createRecorder();

  // Activate the Explorer tab.
  await win.locator('.dv-tab', { hasText: 'Explorer' }).first().click();
  await sleep(800);

  // The worktree dropdown (aria-label="Worktree") — the Explorer instance.
  const explorerTrigger = win.getByLabel('Worktree').last();
  const triggerText = (await explorerTrigger.textContent())?.trim() ?? '';
  record('dropdown labels workspace as "<dir> - <branch>"', triggerText.includes(workspaceLabel), `trigger="${triggerText}"`);

  // Open it and check options: the workspace + an Explorer-only "Root (/)".
  await explorerTrigger.click();
  await sleep(400);
  const rootOptionCount = await win.getByRole('option', { name: 'Root (/)' }).count();
  record('offers an Explorer-only "Root (/)" option', rootOptionCount > 0);

  // Select Root.
  await win.getByRole('option', { name: 'Root (/)' }).first().click();
  await sleep(1500);

  // The tree now lists filesystem-root entries (e.g. "Users" on macOS), which the
  // project tree never contains.
  const usersCount = await win.getByText('Users', { exact: true }).count();
  record('selecting Root lists the filesystem root', usersCount > 0, `Users entries=${usersCount}`);

  // Changes isolation: the Changes panel still shows the project's changes, not root.
  await win.locator('.dv-tab', { hasText: 'Changes' }).first().click();
  await sleep(1000);
  const projectFile = await win.getByText('notes.ts', { exact: false }).count();
  const rootInChanges = await win.getByText('Users', { exact: true }).count();
  record('Changes panel unaffected by Explorer root selection', projectFile > 0 && rootInChanges === 0, `projectFile=${projectFile}, rootLeak=${rootInChanges}`);

  await closeApp(app);
  await cleanup(RUN);

  const allPass = results.every((r) => r.pass);
  console.log(`\n${allPass ? '✅ ALL PASS' : '❌ FAILURES'}`);
  process.exit(allPass ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  await cleanup(RUN);
  process.exit(1);
});
