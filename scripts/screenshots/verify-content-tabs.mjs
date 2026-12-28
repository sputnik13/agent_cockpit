// End-to-end check of Content panel tabs in the REAL built app (isolated
// profile + private mux home): opening files from Changes adds tabs, re-opening a
// file reuses its tab, tabs are labelled with the filename and carry the full
// path as their title, closing works, and the tabs are restored after a full
// app restart on the same profile.
//
// Run (build first):  npm run build && node scripts/screenshots/verify-content-tabs.mjs
import { generateFixture, FIXTURE_DIR } from './fixture.mjs';
import { createRecorder, createRun, launchApp, addProject, closeApp, stopDaemon, cleanup, sleep } from './driver.mjs';

const RUN = createRun('vtabs');
const launch = () => launchApp(RUN, { timeout: 15000 });

const tabs = (win) => win.getByRole('tablist', { name: 'Open files' }).getByRole('tab');

async function main() {
  generateFixture();
  const { results, record } = createRecorder();

  let { app, win } = await launch();
  const errors = [];
  win.on('pageerror', (e) => errors.push(String(e)));
  await addProject(win, { label: 'Demo', connection: { kind: 'local', rootPath: FIXTURE_DIR } });

  await win.locator('.dv-tab', { hasText: 'Changes' }).first().click();
  await sleep(800);
  for (const name of ['notes.ts', 'search.ts', 'README.md']) {
    await win.getByText(name, { exact: false }).first().click();
    await sleep(600);
  }
  record(
    'three opened files give three tabs',
    (await tabs(win).count()) === 3,
    `count=${await tabs(win).count()}`,
  );

  await win.getByText('notes.ts', { exact: false }).first().click();
  await sleep(500);
  record('re-opening an open file reuses its tab', (await tabs(win).count()) === 3);
  const active = await win
    .locator('[role="tablist"][aria-label="Open files"] [aria-selected="true"]')
    .first()
    .textContent();
  record(
    'the re-opened file is the active tab',
    active?.trim() === 'notes.ts',
    `active="${active?.trim()}"`,
  );
  const title = await tabs(win).first().getAttribute('title');
  // macOS resolves the temp fixture dir to /private/var/..., so match the stable tail.
  record(
    'tab title is the fully-qualified path',
    typeof title === 'string' &&
      title.startsWith('/') &&
      title.endsWith('/agent-cockpit-demo/src/notes.ts'),
    `title="${title}"`,
  );

  await win.getByRole('button', { name: 'Close search.ts' }).click();
  await sleep(300);
  record('closing a tab removes it', (await tabs(win).count()) === 2);

  // Restart on the same profile: tabs are restored.
  await closeApp(app);
  await stopDaemon(RUN);
  ({ app, win } = await launch());
  await win.waitForLoadState('domcontentloaded');
  await sleep(5000);
  const restored = await tabs(win).allTextContents();
  record(
    'tabs are restored after an app restart',
    restored.join(',') === 'notes.ts,README.md',
    `restored=${restored.join(',')}`,
  );
  record('no uncaught renderer errors', errors.length === 0, errors.join(' | '));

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
