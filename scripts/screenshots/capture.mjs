// Boots the built Electron app against the demo fixture (see fixture.mjs) in a
// fully isolated instance and captures README screenshots into docs/images/.
//
// Run via `npm run screenshots` (builds first) or directly with `node`.
// Isolation (see docs/BUILD.md "Running an isolated instance"):
//   --user-data-dir  → empty profile, so only the demo project is ever shown.
//   COCKPIT_MUX_HOME → a private, ephemeral mux daemon, so the running app is untouched.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { generateFixture } from './fixture.mjs';
import { createRun, launchApp, addProject, closeApp, cleanup, sleep } from './driver.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const OUT_DIR = join(ROOT, 'docs', 'images');

const RUN = createRun('shots');
// A Nerd Font so powerline/git glyphs in the demo prompt render correctly.
const FONT_FAMILY = 'RobotoMono Nerd Font Mono';

async function shot(win, name) {
  await win.screenshot({ path: join(OUT_DIR, `${name}.png`) });
  console.log('  •', `docs/images/${name}.png`);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log('Generating demo fixture…');
  const fixture = generateFixture();

  console.log('Launching isolated app…');
  const { app, win } = await launchApp(RUN);

  // Deterministic window size for stable screenshots.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1480, 920);
  });
  await sleep(600);

  // Set the Nerd Font, then add + activate the demo project through the real IPC.
  // Reloading re-hydrates the renderer from the persisted store and the provider
  // goes live with the chosen font.
  console.log('Configuring + adding demo project…');
  // The driver reloads and waits for the local provider to connect and the panels (changes, workgraph) to load.
  await addProject(win, {
    label: 'Demo Notes',
    connection: { kind: 'local', rootPath: fixture },
    settings: { fontFamily: FONT_FAMILY },
  });

  console.log('Capturing…');
  await shot(win, 'workspace');

  // Open a changed file so the diff/content viewer is populated, then capture.
  try {
    await win.getByText('src/notes.ts', { exact: false }).first().click({ timeout: 5000 });
    await sleep(1200);
    await shot(win, 'content-diff');
  } catch (e) {
    console.warn('  (skipped content-diff shot:', e.message, ')');
  }

  // Select the in-progress task so Task Detail is populated, then capture.
  try {
    await win.getByText('Add full-text search', { exact: false }).first().click({ timeout: 5000 });
    await sleep(1000);
    await shot(win, 'workgraph-task-detail');
  } catch (e) {
    console.warn('  (skipped task-detail shot:', e.message, ')');
  }

  // Switch to the Review preset (Content viewer centered) and open guide.md
  // from Changes — its one-word intro edit shows intraline diff highlighting
  // while both a Mermaid and a Graphviz (dot) diagram render underneath, all
  // in one short, unscrolled view.
  try {
    const isMac = process.platform === 'darwin';
    await win.keyboard.press(isMac ? 'Meta+r' : 'Control+r');
    await sleep(600);
    await win.locator('.dv-tab', { hasText: 'Changes' }).first().click();
    await sleep(600);
    await win.getByText('guide.md', { exact: false }).first().click({ timeout: 5000 });
    await sleep(1200);
    // Taller than the standard 1480x920 so both stacked diagrams clear the
    // fold — this is the last shot, so the size change doesn't affect the
    // composition of any earlier screenshot.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(1480, 1200);
    });
    await sleep(400);
    await shot(win, 'review-diagrams');
  } catch (e) {
    console.warn('  (skipped review-diagrams shot:', e.message, ')');
  }

  // app.close() can hang on teardown; do not block on it.
  await closeApp(app);
  await cleanup(RUN);
  console.log('Done.');
}

main().catch(async (e) => {
  console.error(e);
  await cleanup(RUN);
  process.exit(1);
});
