// Capture the real desktop UI with synthetic sessions in an isolated, disposable project.
// Run via npm run screenshots, or run this script after building the app.
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateFixture } from './fixture.mjs';
import { createRun, launchApp, addProject, closeApp, cleanup, sleep } from './driver.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(ROOT, 'docs', 'images');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

function demoAgentData({ ipcMain }, folder) {
  const profiles = [
    { key: 'ENGINEERING', label: 'Engineering', generation: '1' },
    { key: 'WRITING', label: 'Writing', generation: '2' },
  ];
  const sessionId = 'd210d285-22b8-46f7-81fa-4e1cb8ee1594';
  const agentId = 'demo-codex';
  const entries = [
    { key: 'request', type: 'user', text: 'Add a search command that finds notes by title or body. Keep the matching case-insensitive and document the behavior.' },
    { key: 'command', type: 'item', item: {
      id: 'command', kind: 'command', status: 'completed', title: 'Check the changes', input: 'git diff --check', output: '',
    } },
    { key: 'response', type: 'item', item: {
      id: 'response', kind: 'message', title: '', status: 'completed',
      output: '**Search is ready to review.**\n\n- `src/notes.ts` matches titles and note bodies without case sensitivity.\n- `src/search.ts` prints the matching notes.\n- The guide explains the search flow and includes a short example.\n\n`git diff --check` passed.',
    } },
  ];
  const replace = (channel, handle) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, request) => handle(request));
  };
  replace('agent:list', () => ({ hosts: [{ agentId, harness: 'codex', root: folder, title: 'Add note search', startedAt: Date.now(), sessionId }] }));
  replace('agent:attach', () => ({ ok: true }));
  replace('agent:snapshot', () => ({ snapshot: {
    epoch: 'demo', seq: entries.length, state: 'idle', detail: null, session: null, entries, omitted: 0, size: 860,
    pending: [], plans: {}, usage: null, limits: null, commands: [], models: [], currentModel: null, settings: [],
    queue: [], agentId, cwd: folder, harness: 'codex', link: 'attached', linkDetail: null,
  } }));
  replace('agent:status-watch', () => ({ statuses: [] }));
  replace('agent:panes-reconcile', ({ projectId }) => ({ projectId, supported: false, canCreate: false, panes: [], created: [] }));
  replace('agent:launch-profiles-get', () => ({ profiles, defaultKey: 'ENGINEERING' }));
  replace('agent:launch-profile-preview', ({ override }) => {
    const profile = profiles.find(({ key }) => key === override) ?? profiles[0];
    return { hostId: 'local', key: profile.key, generation: profile.generation, namespace: 'e'.repeat(64),
      codexAccountReady: true, codexHasChatGPT: true, claudeAccountReady: true,
      piAccountReady: true, agyAccountReady: true, grokAccountReady: true };
  });
  replace('agent:availability', () => ({ availability: Object.fromEntries(
    ['claude', 'codex', 'pi', 'agy', 'grok'].map((harness) => [harness, { available: true }]),
  ) }));
  replace('agent:consent-check', ({ dir }) => ({ consented: true, path: dir }));
  replace('agent:list-sessions', () => ({ sessions: [{ id: sessionId, title: 'Add note search', updatedAt: Date.now(), fromCockpit: true }] }));
  replace('agent:start-choices', () => ({ choices: { models: [], efforts: [] } }));
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const demo = mkdtempSync(join('/tmp', 'cockpit-readme-'));
  const run = createRun('shots', { userDataDir: join(demo, 'profile') });
  let app;
  try {
    const fixture = generateFixture(join(demo, 'notes-lab'));
    // Keep the wide-line test case in the verification fixture, outside the README diff.
    const notes = join(fixture, 'src', 'notes.ts');
    const sample = readFileSync(notes, 'utf8').split('// Intentionally long line', 1)[0];
    writeFileSync(notes, sample.trimEnd() + '\n');
    const launched = await launchApp(run, { timeout: 12000 });
    app = launched.app;
    const { win } = launched;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1480, 920));
    await app.evaluate(demoAgentData, fixture);
    await addProject(win, { label: 'Notes Lab', connection: { kind: 'local', rootPath: fixture } });

    const shots = [];
    const shot = async (name, target = win) => {
      const file = `${name}.png`;
      await target.screenshot({ path: join(demo, file), animations: 'disabled' });
      shots.push(file);
    };
    const openChangedFile = async (path, fileName) => {
      await win.locator('.dv-tab', { hasText: /^Changes$/ }).first().click();
      await win.getByTestId('change-file-row').filter({ hasText: path }).click();
      await win.getByTestId('content-file-bar').getByText(fileName, { exact: true }).waitFor();
    };
    await win.getByRole('button', { name: 'Layout: Edit' }).click();
    await win.getByRole('menuitem', { name: 'Columns 1:2:1' }).click();
    const agent = win.getByRole('tab', { name: /Add note search/ }).first();
    await agent.click();
    await win.getByText('Search is ready to review.', { exact: true }).waitFor();
    await win.getByText('Add full-text search', { exact: true }).first().click();
    await win.getByText('Tokenizing on whitespace for now; ranking comes later.', { exact: false }).first().waitFor();
    await openChangedFile('src/notes.ts', 'notes.ts');
    await shot('workspace');
    await shot('workgraph-task-detail', win.locator('[data-panel-id="taskDetail"]'));

    await win.keyboard.press(`${MOD}+Shift+T`);
    const launcher = win.getByRole('dialog', { name: 'New agent', exact: true });
    await launcher.getByRole('radio', { name: 'Codex' }).check();
    await launcher.getByText('Engineering on This computer.', { exact: false }).waitFor();
    await launcher.getByRole('radio', { name: /Add note search/ }).waitFor();
    await shot('launch-profiles', launcher);
    await win.keyboard.press('Escape');

    await win.getByRole('button', { name: 'Layout: Edit' }).click();
    await win.getByRole('menuitemcheckbox', { name: 'Review', exact: false }).click();
    await win.getByRole('button', { name: 'Layout: Review' }).waitFor();
    await openChangedFile('src/notes.ts', 'notes.ts');
    const modes = win.getByRole('tablist', { name: 'Content mode' });
    await modes.getByRole('tab', { name: 'Diff', exact: true }).click();
    await shot('content-diff');

    await openChangedFile('guide.md', 'guide.md');
    await modes.getByRole('tab', { name: 'Rendered', exact: true }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1480, 1120));
    await win.locator('.agent-cockpit-markdown').getByRole('button', { name: 'Reset zoom', exact: true }).nth(1).waitFor();
    await sleep(450);
    await shot('review-diagrams');
    for (const file of shots) {
      copyFileSync(join(demo, file), join(OUT_DIR, file));
      console.log(`Captured docs/images/${file}`);
    }
  } finally {
    if (app) await closeApp(app);
    await cleanup(run);
    rmSync(demo, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
