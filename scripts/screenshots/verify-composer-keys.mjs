// End-to-end check of the agent message box's command-line keys (docs/design/ui-pane-keybindings.md) in the REAL built
// app: an isolated temporary profile and a private mux home, one local project, no harness. Main's agent IPC is replaced
// with fakes that list one Claude session and take every sent message; the sent-message history is main's own (the
// real store in the temporary profile), so a relaunch on the same profile checks that it is kept. Keys are pressed
// through Playwright (CDP key events), so the browser's own editing and undo history are the real ones, which jsdom
// does not have.
//
// Checks: each editing key the platform claims (macOS: Control+A/E/B/F/K/U/W/D/H/T/Y/J, Option+Backspace,
// Option+Delete; elsewhere the same less Control+A/T/W, plus Alt+B/F/D/Y), undo (Control+/) after Control+W,
// Control+K, a yank and a recall, Up and Down over sent messages with a draft that wraps over several rows and has two
// lines, Control+R search (Enter uses the match without sending, Escape restores, focus back in the box; while the
// match is previewed neither the Send button nor Enter in the box sends the hidden draft; an accepted match sets the
// draft aside), the set-aside draft surviving a project switch (the pane remounts), F1, that plain typing still works,
// and that the history survives a relaunch.
//
// Run (build first, with native modules built for Electron):
//   npm run build && node scripts/screenshots/verify-composer-keys.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRun, launchApp, closeApp, cleanup, createRecorder, sleep } from './driver.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const RUN = mkdtempSync(join(ROOT, 'tmp', 'verify-composer-keys-'));
const DRIVER_RUN = createRun('vck', { userDataDir: join(RUN, 'profile') });
const MAC = process.platform === 'darwin';

function repo(name) {
  const dir = join(RUN, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

/** Runs in main: one fake Claude session per project; every send is kept in `globalThis.__sent`. */
function fakeAgents({ ipcMain }) {
  globalThis.__sent = [];
  const host = (projectId) => ({ agentId: `${projectId.slice(0, 8)}-claude`, harness: 'claude', root: '/', title: 'claude fake', startedAt: 1, sessionId: `s-${projectId}` });
  const snapshot = (agentId) => ({
    epoch: 'e1', seq: 1, state: 'idle', detail: null, session: null,
    entries: [{ key: 'u0', type: 'user', text: 'hello' }], omitted: 0, size: 10,
    pending: [], plans: {}, usage: null, limits: null, commands: [{ name: 'review', description: 'Review' }], models: [], currentModel: null, settings: [],
    queue: [], agentId, cwd: '/', harness: 'claude', link: 'attached', linkDetail: null,
  });
  const replace = (channel, fn) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_e, req) => fn(req));
  };
  replace('agent:list', (req) => ({ hosts: [host(req.projectId)] }));
  replace('agent:attach', () => ({ ok: true }));
  replace('agent:snapshot', (req) => ({ snapshot: snapshot(req.agentId) }));
  replace('agent:status-watch', () => ({ statuses: [] }));
  replace('agent:panes-reconcile', (req) => ({ projectId: req.projectId, supported: false, canCreate: false, panes: [], created: [] }));
  replace('agent:send', (req) => {
    globalThis.__sent.push(req.text);
    return {};
  });
}

async function main() {
  const proj = repo('proj-keys');
  const other = repo('proj-other');
  const { record, results } = createRecorder();
  let app;
  let win;
  const start = async (first) => {
    ({ app, win } = await launchApp(DRIVER_RUN, { timeout: 15000 }));
    await win.waitForLoadState('domcontentloaded');
    await app.evaluate(fakeAgents);
    if (first) {
      await win.evaluate(async ([root, second]) => {
        const p = await window.api.projects.add({ label: 'KeysProj', connection: { kind: 'local', rootPath: root } });
        await window.api.projects.add({ label: 'OtherProj', connection: { kind: 'local', rootPath: second } });
        await window.api.projects.activate(p.id);
      }, [proj, other]);
    }
    await win.reload();
    await win.waitForLoadState('domcontentloaded');
    await sleep(4000);
    await win.locator('[role="tab"]', { hasText: 'claude fake' }).first().click();
    await sleep(800);
    await box().click();
  };
  const box = () => win.locator('textarea[data-composer-input]').first();
  const state = () =>
    win.evaluate(() => {
      const el = document.querySelector('textarea[data-composer-input]');
      return { value: el.value, start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el, readOnly: el.readOnly };
    });
  /** Replace the box's text by typing (select all with the platform's own key first), caret at `caret` (default: end). */
  const setText = async (text, caret) => {
    await box().focus();
    await win.keyboard.press(MAC ? 'Meta+a' : 'Control+a');
    await win.keyboard.press('Backspace');
    if (text) await win.keyboard.insertText(text);
    if (caret !== undefined) await win.evaluate((c) => document.querySelector('textarea[data-composer-input]').setSelectionRange(c, c), caret);
  };
  const sent = () => app.evaluate(() => [...globalThis.__sent]);
  const press = async (k) => {
    await win.keyboard.press(k);
    await sleep(30);
  };
  const expectState = async (name, want) => {
    const s = await state();
    const pass = Object.entries(want).every(([k, v]) => s[k] === v);
    record(name, pass, pass ? '' : `got ${JSON.stringify(s)} want ${JSON.stringify(want)}`);
    return s;
  };

  try {
    await start(true);

    // ---- moving
    await setText('one two three', 4);
    if (MAC) {
      await press('Control+a');
      await expectState('Control+A: start of line', { start: 0, end: 0 });
    }
    await press('Control+e');
    await expectState('Control+E: end of line', { start: 13, end: 13 });
    await press('Control+b');
    await expectState('Control+B: back a character', { start: 12 });
    await press('Control+f');
    await expectState('Control+F: forward a character', { start: 13 });
    if (!MAC) {
      await press('Alt+b');
      await expectState('Alt+B: back a word', { start: 8 });
      await press('Alt+f');
      await expectState('Alt+F: forward a word', { start: 13 });
    }

    // ---- killing, yanking and undo
    await setText('see src/app/main.ts');
    if (MAC) {
      await press('Control+w');
      await expectState('Control+W: cut back to the space', { value: 'see ' });
      await press('Control+Slash');
      await expectState('Control+/ after Control+W: undone', { value: 'see src/app/main.ts' });
    }
    await setText('see src/app/main.ts');
    await press('Alt+Backspace');
    await expectState('Option/Alt+Backspace: cut one word', { value: 'see src/app/main.' });
    await setText('keep this away', 4);
    await press('Control+k');
    await expectState('Control+K: cut to the end of the line', { value: 'keep' });
    await press('Control+Slash');
    await expectState('Control+/ after Control+K: undone', { value: 'keep this away' });
    await setText('X', 0);
    await press('Control+y');
    await expectState('Control+Y: yank the last cut', { value: ' this awayX' });
    await press('Control+Slash');
    await expectState('Control+/ after a yank: undone', { value: 'X' });
    await setText('abc\ndef', 7);
    await press('Control+u');
    await expectState('Control+U: cut to the start of the line', { value: 'abc\n', start: 4 });
    await press('Control+u');
    await expectState('Control+U again at a line start: the line break before it', { value: 'abc', start: 3 });
    if (!MAC) {
      await setText('first second', 12);
      await press('Alt+Backspace');
      await press('x');
      await press('Backspace');
      await setText('third', 5);
      await press('Alt+Backspace');
      await setText('', 0);
      await press('Control+y');
      await press('Alt+y');
      await expectState('Alt+Y right after a yank: the older cut', { value: 'second' });
    }
    await setText('a big word', 2);
    await press(MAC ? 'Alt+Delete' : 'Alt+d');
    await expectState('Option+Delete / Alt+D: cut forward one word', { value: 'a  word' });
    await setText('abc', 1);
    await press('Control+d');
    await expectState('Control+D: delete forward', { value: 'ac' });
    await setText('', 0);
    await press('Control+d');
    await expectState('Control+D on an empty box: nothing', { value: '' });
    await setText('abc', 2);
    await press('Control+h');
    await expectState('Control+H: delete back', { value: 'ac' });
    if (MAC) {
      await setText('abcd', 2);
      await press('Control+t');
      await expectState('Control+T: swap around the caret', { value: 'acbd', start: 3 });
    }
    await setText('line', 4);
    await press('Control+j');
    await expectState('Control+J: a new line, nothing sent', { value: 'line\n' });
    record('Control+J sent nothing', (await sent()).length === 0);

    // ---- sending, recall and the draft set aside
    await setText('first sent message');
    await press('Enter');
    await setText('/review');
    await sleep(150);
    await press('Escape'); // close the command list, then send the full name
    await press('Enter');
    await sleep(400);
    record('Enter still sends (two messages)', JSON.stringify(await sent()) === JSON.stringify(['first sent message', '/review']), JSON.stringify(await sent()));
    await setText('');
    await press('ArrowUp');
    await expectState('Up in an empty box: the newest sent message', { value: '/review' });
    record('a recalled /command opens no command list', (await win.locator('[role="listbox"][aria-label="Commands and skills"]').count()) === 0);
    await press('ArrowUp');
    await expectState('Up again: the older one', { value: 'first sent message' });
    await press('Control+Slash');
    await expectState('Control+/ after a recall: the recall undone', { value: '/review' });
    await setText('');

    // A wrapped, two-line draft: Up inside it moves the caret; only at the top row does it recall.
    const long = 'wrapped '.repeat(60).trim();
    const draft = `${long}\nsecond line`;
    await setText(draft, long.length);
    await press('ArrowUp');
    const afterUp = await state();
    record(
      'Up on a lower row of a wrapped first line moves the caret, recalls nothing',
      afterUp.value === draft && afterUp.start < long.length,
      `caret ${long.length} -> ${afterUp.start}`,
    );
    for (let i = 0; i < 20 && (await state()).value === draft; i++) await press('ArrowUp');
    await expectState('Up at the top row: the newest sent message, the draft set aside', { value: '/review' });
    record('the line under the box says the draft is set aside', (await win.locator('[data-composer-status]').first().textContent())?.includes('Draft set aside') === true);
    await press('ArrowDown');
    await expectState('Down past the newest: the draft back exactly', { value: draft });

    // The set-aside draft survives a project switch (the pane unmounts and mounts again).
    await setText('keep me');
    await press('ArrowUp');
    await expectState('Up over a draft before a project switch', { value: '/review' });
    await win.getByText('OtherProj', { exact: true }).first().click();
    await sleep(1500);
    await win.getByText('KeysProj', { exact: true }).first().click();
    await sleep(1500);
    await win.locator('[role="tab"]', { hasText: 'claude fake' }).first().click();
    await sleep(500);
    await box().focus();
    await expectState('after switching away and back the box still holds the recalled message', { value: '/review' });
    record(
      'after the switch the line under the box still says the draft is set aside',
      (await win.locator('[data-composer-status]').first().textContent())?.includes('Draft set aside') === true,
    );
    await win.evaluate(() => {
      const el = document.querySelector('textarea[data-composer-input]');
      el.setSelectionRange(el.value.length, el.value.length);
    });
    await press('ArrowDown');
    await expectState('after the switch, Down brings the draft back', { value: 'keep me' });

    // ---- reverse search
    await setText('half typed');
    await press('Control+r');
    await sleep(200);
    const inSearch = await win.evaluate(() => document.activeElement?.hasAttribute('data-composer-search') === true);
    record('Control+R: the search field has the keyboard', inSearch);
    await win.keyboard.type('first');
    await sleep(100);
    await expectState('typing narrows; the box previews the match read-only', { value: 'first sent message', readOnly: true });
    const sendButton = win.locator('button[aria-label="Send"]').first();
    record('while the match is previewed the Send button is off', await sendButton.isDisabled());
    await sendButton.click({ force: true });
    await box().focus();
    await press('Enter');
    await press(MAC ? 'Meta+Enter' : 'Control+Enter');
    await sleep(300);
    record('nothing sends the hidden draft (Send, Enter, primary+Enter in the box)', (await sent()).length === 2, JSON.stringify(await sent()));
    await win.locator('input[data-composer-search]').first().focus();
    await press('Enter');
    await sleep(200);
    await expectState('Enter puts the match in the box and the keyboard back there', { value: 'first sent message', focused: true, readOnly: false });
    record('Enter in the search sent nothing', (await sent()).length === 2);
    record('an accepted match sets the draft aside', (await win.locator('[data-composer-status]').first().textContent())?.includes('Draft set aside') === true);
    await press('ArrowDown');
    await press('ArrowDown');
    await expectState('Down from the accepted match brings the draft back', { value: 'half typed' });
    await setText('my draft');
    await press('Control+r');
    await sleep(150);
    await win.keyboard.type('review');
    await press('Escape');
    await sleep(200);
    await expectState('Escape closes the search and restores the draft', { value: 'my draft', focused: true });

    // ---- cheat sheet, typing
    await press('F1');
    await sleep(300);
    record('F1 opens "Composer keys"', (await win.getByRole('dialog', { name: 'Composer keys' }).count()) === 1);
    await press('Escape');
    await sleep(400);
    await expectState('Escape closes it and the box has the keyboard again', { focused: true });
    await setText('');
    await win.keyboard.type('plain typing, fast: the quick brown fox 123 @#!', { delay: 5 });
    await expectState('plain typing still reaches the box', { value: 'plain typing, fast: the quick brown fox 123 @#!' });

    // ---- the history survives a relaunch on the same profile
    await closeApp(app, 5000);
    app = undefined;
    await start(false);
    await setText('');
    await sleep(500);
    await press('ArrowUp');
    await expectState('after a relaunch, Up recalls the newest sent message (kept in the profile)', { value: '/review' });
  } finally {
    if (app) await closeApp(app, 5000);
    await cleanup(DRIVER_RUN);
    rmSync(RUN, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
