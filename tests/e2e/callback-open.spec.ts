/**
 * `cockpit open` from a real terminal pane of the BUILT app (scenario 16, live): the file
 * opens as a Content tab and the terminal keeps the keyboard.
 *
 * The panes are Cockpit mux panes. The run (`support/callbackRun.ts`) writes no backend
 * into its profile: the profile is fresh at the first launch, so the app resolves and
 * records its own default terminal backend, and the spec then selects the xterm DOM
 * renderer, whose DOM it queries, through the app's settings call. Everything the run
 * touches is owned by the run and removed afterwards (an Electron profile, a mux home with
 * an ephemeral daemon, HOME, two throwaway git projects); the teardown fails on any
 * process, socket, pane shell or directory left behind. The window is kept hidden
 * (`COCKPIT_PLAYWRIGHT_HEADLESS`) so the run never takes the developer's real desktop
 * focus; DOM focus inside the page is what is asserted, and that does not need an
 * OS-focused window.
 *
 * The shell in the pane is `/bin/sh`: no rc files, no prompt framework, no first-run
 * wizard, so what is typed and what is printed are predictable.
 */
import { expect, test, type Locator } from '@playwright/test';
import { basename, join } from 'node:path';
import { CallbackRun, type Pane, type PaneEnv, type Project } from './support/callbackRun';

let run: CallbackRun;
let projectA: Project;
let projectB: Project;
/** A's first terminal: the mux pane every test types into. */
let paneA: Pane;
/** B's first terminal, as its shell reported it. */
let envB: PaneEnv;

const contentTabs = (): Locator => run.contentTabs();

/** Close the Content panel the way a user does (its Dockview tab's close button). */
async function closeContentPanel(): Promise<void> {
  const tab = run.page.locator('.dv-tab', { hasText: 'Content' });
  await tab.hover();
  await tab.locator('.dv-default-tab-action').click({ force: true });
  await expect(run.page.locator('[data-panel-id="content"]')).toHaveCount(0);
}

/**
 * Whether `locator`'s element is actually what a user would see and hit at its position
 * (not merely rendered: a maximized panel covers the groups behind it without removing
 * them, and Playwright's own visibility check ignores that).
 */
const isOnScreen = (locator: Locator): Promise<boolean> =>
  locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return top !== null && (top === el || el.contains(top));
  });

/** Type a shell command into the focused terminal and run it. */
async function typeCommand(command: string): Promise<void> {
  await run.page.keyboard.type(command);
  await run.page.keyboard.press('Enter');
}

/**
 * Prove the keyboard still reaches A's shell: type an arithmetic echo whose OUTPUT
 * (`e2e-<a+b>`) differs from the typed text (`e2e-$((a+b))`), so only the shell having run
 * it can satisfy the assertion.
 */
async function expectShellResponds(a: number, b: number): Promise<void> {
  await typeCommand(`echo e2e-$((${a}+${b}))`);
  await expect(paneA.rows).toContainText(`e2e-${a + b}`);
}

/** Focus A's pane as a click would, and check the keyboard is there. */
async function focusPaneA(): Promise<void> {
  await paneA.input.focus();
  await run.expectTerminalFocused();
}

test.describe.serial('cockpit open from a terminal pane', () => {
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    run = new CallbackRun({ name: 'open', profile: 'spaced' });
    const rootA = run.makeProject('project-a', {
      'README.md': '# project A\n',
      'notes/todo.md': '- one\n',
      'docs/plan.md': '# plan\n',
      'docs/extra.md': '# extra\n',
    });
    const rootB = run.makeProject('project-b', { 'b-only.md': '# only in B\n' });
    await run.launch();
    projectA = await run.openFirstProject('Project A', rootA);
    projectB = { id: '', label: 'Project B', root: rootB };
    // The terminal is a mux pane: the mux reports it, under the key the app chose.
    paneA = await run.firstTerminalPane(projectA);
    await run.awaitShell(paneA, basename(projectA.root));
  });

  test.afterAll(async () => {
    await run?.teardown();
  });

  test('the pane has the callback variables, and the Content panel starts empty', async () => {
    await focusPaneA();
    await typeCommand('echo "cli=[$COCKPIT_CLI]"');
    await expect(paneA.rows).toContainText(/cli=\[\/.*\/callback\/bin\/cockpit\]/);
    const env = await run.env(paneA, 'a-root');
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY'], 'a mux pane, with its own key').toBe(paneA.name);
    await expect(contentTabs()).toHaveCount(0);
  });

  test('`"$COCKPIT_CLI" open README.md` adds a Content tab and the terminal keeps the keyboard', async () => {
    await focusPaneA();

    await typeCommand('"$COCKPIT_CLI" open README.md');

    const tab = contentTabs().filter({ hasText: 'README.md' });
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute('title', join(projectA.root, 'README.md'));
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await run.expectTerminalFocused();

    // Not just "activeElement": the very next keystrokes still reach the shell.
    await expectShellResponds(20, 22);
    await run.expectTerminalFocused();
  });

  test('opening the same file again reuses its tab; another file adds one; focus never moves', async () => {
    await paneA.input.focus();
    await typeCommand('"$COCKPIT_CLI" open README.md');
    await typeCommand('"$COCKPIT_CLI" open notes/todo.md');
    await expect(contentTabs()).toHaveCount(2);
    await expect(contentTabs().filter({ hasText: 'todo.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await run.expectTerminalFocused();
    await expectShellResponds(30, 3);
  });

  test('with the Content panel closed, an open brings it back without taking the keyboard', async () => {
    await closeContentPanel();

    await focusPaneA();
    await typeCommand('"$COCKPIT_CLI" open docs/plan.md');

    await expect(run.page.locator('[data-panel-id="content"]')).toBeVisible();
    await expect(contentTabs().filter({ hasText: 'plan.md' })).toBeVisible();
    await run.expectTerminalFocused();
    await expectShellResponds(40, 4);
  });

  test('with the terminal maximized an open is declined: the keyboard stays and a status cue offers Show', async () => {
    // The terminal's Dockview group: its header (outside the panel body) holds the
    // maximize control.
    const terminalPanel = run.page.locator('.dv-groupview', {
      has: run.page.locator('[data-panel-id="terminal"]'),
    });
    // Maximizing is the user's explicit choice; showing Content would have to undo it.
    await terminalPanel.getByRole('button', { name: 'Maximize panel' }).click();
    await expect(terminalPanel.getByRole('button', { name: 'Restore panel' })).toBeVisible();
    await focusPaneA();

    await typeCommand('"$COCKPIT_CLI" open docs/extra.md');

    const cue = run.page.locator('[data-active-project]').getByRole('status');
    await expect(cue).toContainText('Opened extra.md in Content (hidden)');
    await expect(cue).toContainText('Show');
    await run.expectTerminalFocused();
    await expectShellResponds(60, 6); // still typing into the (still maximized) terminal
    // Recorded (its tab is the selected one and its document rendered) but NOT on screen,
    // and the maximized state was left alone.
    const tab = contentTabs().filter({ hasText: 'extra.md' });
    await expect(tab).toHaveCount(1);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    const extraDoc = run.page
      .locator('[data-panel-id="content"]')
      .getByRole('heading', { name: 'extra' });
    await expect(extraDoc).toBeAttached();
    expect(await isOnScreen(extraDoc)).toBe(false);
    await expect(terminalPanel.getByRole('button', { name: 'Restore panel' })).toBeVisible();

    // Show is an explicit request: it exits the maximized state, shows the file and takes the focus.
    await cue.getByRole('button', { name: 'Show extra.md in Content' }).click();
    await expect(terminalPanel.getByRole('button', { name: 'Maximize panel' })).toBeVisible();
    await expect.poll(() => isOnScreen(extraDoc)).toBe(true);
    await expect(cue).toBeEmpty();
    await expect.poll(() => run.focusOwner()).toMatchObject({ panel: 'content' });
  });

  test('an open for a project that is NOT active only records its tab: no switch, no reveal', async () => {
    // B becomes a live background session (activate it, then go back to A).
    projectB = await run.addProject(projectB.label, projectB.root, true);
    await run.expectActiveProject(projectB);
    const paneB = await run.firstTerminalPane(projectB);
    await run.awaitShell(paneB, basename(projectB.root));
    envB = await run.env(paneB, 'b-root');
    expect(envB.vars['COCKPIT_CALLBACK_SOCK'], "B's own socket").toMatch(/\.sock$/);
    await run.activate(projectA);
    await expect(contentTabs()).toHaveCount(4);

    // A's Content panel is closed: a wrongly revealing handler would bring it back.
    await closeContentPanel();
    await focusPaneA();

    // The real CLI, aimed at B's own socket, from outside any pane (no pane key).
    const result = run.cliOutsidePane(
      {
        COCKPIT_CLI: envB.vars['COCKPIT_CLI']!,
        COCKPIT_CALLBACK_SOCK: envB.vars['COCKPIT_CALLBACK_SOCK']!,
      },
      ['open', join(projectB.root, 'b-only.md')],
    );
    expect(result).toMatchObject({ rc: 0, stderr: '' });

    // A is untouched: still the active project, its Content panel still closed, the
    // keyboard still in its terminal. (The open is asynchronous: give it every chance to
    // land in the wrong place before asserting that it did not.)
    await run.page.waitForTimeout(1_500);
    expect(await run.activeProjectId()).toBe(projectA.id);
    await run.expectActiveProject(projectA);
    await expect(run.page.locator('[data-panel-id="content"]')).toHaveCount(0);
    await run.expectTerminalFocused();
    await expectShellResponds(50, 5);

    // ...and B recorded it: switching there shows the tab.
    await run.activate(projectB);
    await expect(contentTabs().filter({ hasText: 'b-only.md' })).toBeVisible();
  });
});
