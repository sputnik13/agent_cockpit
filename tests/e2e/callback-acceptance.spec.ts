/**
 * Integrated acceptance of the terminal callback socket against the BUILT app: real
 * Cockpit mux panes, driven by keystrokes, with the real `cockpit` CLI.
 * `callback-open.spec.ts` covers the renderer leg on the Cockpit mux (scenario 16); this
 * file covers the rest of the end-to-end scenarios:
 *
 *   17  `cockpit open` from a cockpit-mux pane (including a split and a new window; panes
 *       made by the in-pane `cockpit-mux` commands are asserted to LACK the variables);
 *       two projects never cross, including when the other project started the mux
 *       daemon; paths (a linked worktree, a symlinked directory, an external file) and a
 *       stale or a missing socket
 *   19  restart: the app is relaunched with the mux daemon alive
 *   20  a profile that stored the retired `deterministicSessionNames` on still injects
 *
 * Every run (`support/callbackRun.ts`) owns its own Electron profile, mux home and git projects (under one short directory; the profile of the
 * runs that exercise the /tmp socket fallback is a separate directory under os.tmpdir()),
 * simulates being launched from inside another cockpit pane (the outer app's variables are
 * in the launch environment), and fails if teardown leaves any process, socket, pane shell
 * or directory.
 *
 * Verified on macOS only (the harness and some assertions assume `/tmp` is `/private/tmp`).
 * The mux shortcuts are `ControlOrMeta`: Cmd on macOS, Ctrl elsewhere, like the app.
 */
import { expect, test } from '@playwright/test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { CallbackRun, git, shellQuote, type PaneEnv, type Project } from './support/callbackRun';

const README = '# project A\n';

/** What a pane of `project` must see: its own socket, version, CLI; nothing from the outer app. */
function expectOwnValues(run: CallbackRun, env: PaneEnv, project: Project): string {
  const sock = env.vars['COCKPIT_CALLBACK_SOCK'];
  expect(sock, 'COCKPIT_CALLBACK_SOCK is set').toBeTruthy();
  run.expectSocketLocation(project.id, sock!);
  expect(env.vars['COCKPIT_CALLBACK_VERSION']).toBe('1');
  expect(env.vars['COCKPIT_CLI'], 'COCKPIT_CLI is set').toBeTruthy();
  run.expectCliLink(env.vars['COCKPIT_CLI']!);
  for (const [name, value] of Object.entries(env.vars)) {
    expect(run.isOuter(value), `${name} is not the outer app's value`).toBe(false);
  }
  return sock!;
}

/** A pane that was not given the callback variables (and not the outer app's either). */
function expectNoCallbackVariables(run: CallbackRun, env: PaneEnv, muxHome = run.muxHome): void {
  const callback = Object.keys(env.vars).filter(
    (name) => name.startsWith('COCKPIT_CALLBACK_') || name === 'COCKPIT_CLI',
  );
  expect(callback, 'no callback variable in this pane').toEqual([]);
  // The deliberate isolation overrides are not callback variables and survive the scrub.
  expect(env.vars['COCKPIT_MUX_HOME']).toBe(muxHome);
}

test.describe
  .serial('scenario 17: cockpit-mux panes, a split, a new window, in-pane commands', () => {
  let run: CallbackRun;
  let a: Project;
  let b: Project;
  let sockA = '';
  let rootKey = '';
  let splitKey = '';
  let windowKey = '';
  const cwdName = (project: Project): string => basename(project.root);

  /** The pane keys of `project` that the mux knows, waiting until there are `count`. */
  const paneKeys = async (project: Project, count: number): Promise<string[]> => {
    let keys: string[] = [];
    await expect
      .poll(
        async () => {
          keys = (await run.muxPanes(project)).map((pane) => pane.key);
          return keys.length;
        },
        { timeout: 30_000 },
      )
      .toBe(count);
    return keys;
  };

  /** The key of the pane the mux has selected in `project` (its active session's active window). */
  const selectedPaneKey = async (project: Project): Promise<string | null> => {
    const snapshot = await run.muxTopology(project);
    const session = snapshot.sessions.find((s) => s.sessionId === snapshot.activeSessionId);
    const window = session?.windows.find((w) => w.windowId === session.activeWindowId);
    return window?.panes.find((pane) => pane.paneId === window.activePaneId)?.key ?? null;
  };

  /**
   * Select the pane `key` as a user does (a click in it) and wait until the mux and the keyboard
   * agree on it. Switching windows focuses the window's selected pane on the next frame and again
   * shortly after; typing before the selection is this pane would let that focus move split the
   * typed line across panes. Once the mux selected this pane, every such move targets it.
   */
  const selectPane = async (project: Project, key: string): Promise<void> => {
    const pane = run.keyedPane(key);
    await run.page.locator(`[data-panel-id="terminal"] [data-terminal-key="${key}"]`).click();
    await expect.poll(() => selectedPaneKey(project), { timeout: 15_000 }).toBe(key);
    await expect(pane.input).toBeFocused();
  };

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    run = new CallbackRun({ name: 'mux', backend: 'cockpit-mux', profile: 'spaced' });
    const rootA = run.makeProject('project-a', {
      'README.md': README,
      'docs/plan.md': '# plan\n',
      'notes/todo.md': '- one\n',
    });
    const rootB = run.makeProject('project-b', { 'b-only.md': '# only in B\n' });
    await run.launch();
    a = await run.openFirstProject('Project A', rootA);
    b = { id: '', label: 'Project B', root: rootB };
    rootKey = (await run.firstTerminalPane(a)).name;
  });

  test.afterAll(async () => {
    await run?.teardown();
  });

  test("A's root pane: the variables with its own mux key", async () => {
    const pane = run.keyedPane(rootKey);
    await run.awaitShell(pane, cwdName(a));
    const env = await run.env(pane, 'a-root');
    sockA = expectOwnValues(run, env, a);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY'], 'the app-chosen terminal key').toBe(rootKey);
  });

  test('`"$COCKPIT_CLI" open README.md` adds A\'s tab and the terminal keeps the keyboard', async () => {
    const result = await run.cli(run.keyedPane(rootKey), ['open', 'README.md']);
    expect(result).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([`${a.root}/README.md`]);
    await expect(run.contentTabs().first()).toHaveText('README.md');
    await run.expectTerminalFocused();
    expect(await run.cli(run.keyedPane(rootKey), ['open', './README.md'])).toMatchObject({
      rc: 0,
      stderr: '',
    });
    await run.expectTabs([`${a.root}/README.md`]); // the same tab again, not a second one
  });

  test('a split pane (Cmd+D) has the variables with a key of its own and opens into A', async () => {
    const root = run.keyedPane(rootKey);
    await root.input.focus();
    await run.page.keyboard.press('ControlOrMeta+d');
    const keys = await paneKeys(a, 2);
    splitKey = keys.find((key) => key !== rootKey)!;
    const pane = run.keyedPane(splitKey);
    await run.awaitShell(pane, cwdName(a));
    const env = await run.env(pane, 'a-split');
    expect(expectOwnValues(run, env, a), "the project's socket, shared by its panes").toBe(sockA);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY'], "the split pane's own key").toBe(splitKey);
    expect(splitKey).not.toBe(rootKey);

    const result = await run.cli(pane, ['open', 'docs/plan.md']);
    expect(result).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([`${a.root}/README.md`, `${a.root}/docs/plan.md`]);
    await run.expectTerminalFocused();
  });

  test('a pane made by the in-pane `cockpit-mux pane split` lacks the variables', async () => {
    const [{ paneId }] = (await run.muxPanes(a)).filter((pane) => pane.key === rootKey);
    await run.shell(
      run.keyedPane(rootKey),
      `${shellQuote(run.muxBinary())} --home ${shellQuote(run.muxHome)} pane split ` +
        `--pane ${paneId} --direction vertical --cwd ${shellQuote(a.root)}`,
    );
    const keys = await paneKeys(a, 3);
    const inPaneKey = keys.find((key) => key !== rootKey && key !== splitKey)!;
    const pane = run.keyedPane(inPaneKey);
    await run.awaitShell(pane, cwdName(a));
    const env = await run.env(pane, 'a-inpane-split');
    // The daemon spawned it with the daemon's own environment: no per-project values, no
    // key, and nothing from the OUTER app either (the startup scrub removed it before the
    // daemon was started). The deliberate isolation override survives the scrub.
    expectNoCallbackVariables(run, env);

    // `"$COCKPIT_CLI" open ...` fails in the shell; the documented form explains why.
    const bare = await run.cli(pane, ['open', 'README.md']);
    expect(bare.rc).toBe(127);
    expect(bare.stderr).toContain('not found');
    await run.shell(pane, '"${COCKPIT_CLI:?cockpit callback unavailable}" open README.md');
    await expect(pane.rows).toContainText(/COCKPIT_CLI: cockpit callback unavailable/);
    await run.expectTabs([`${a.root}/README.md`, `${a.root}/docs/plan.md`]);
  });

  test('a new window (Cmd+T) has the variables with a key of its own and opens into A', async () => {
    const known = (await run.muxPanes(a)).map((pane) => pane.key);
    await run.keyedPane(rootKey).input.focus();
    await run.page.keyboard.press('ControlOrMeta+t');
    const keys = await paneKeys(a, known.length + 1);
    windowKey = keys.find((key) => !known.includes(key))!;
    const pane = run.keyedPane(windowKey);
    await run.awaitShell(pane, cwdName(a));
    const env = await run.env(pane, 'a-window');
    expect(expectOwnValues(run, env, a)).toBe(sockA);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY']).toBe(windowKey);

    const result = await run.cli(pane, ['open', 'notes/todo.md']);
    expect(result).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([
      `${a.root}/README.md`,
      `${a.root}/docs/plan.md`,
      `${a.root}/notes/todo.md`,
    ]);
    await run.expectTerminalFocused();
  });

  test('a window made by the in-pane `cockpit-mux window new` lacks the variables', async () => {
    const known = (await run.muxPanes(a)).map((pane) => pane.key);
    const { sessionId } = (await run.muxPanes(a))[0]!;
    await run.shell(
      run.keyedPane(windowKey),
      `${shellQuote(run.muxBinary())} --home ${shellQuote(run.muxHome)} window new ` +
        `--session ${sessionId} --cwd ${shellQuote(a.root)}`,
    );
    const keys = await paneKeys(a, known.length + 1);
    const inPaneKey = keys.find((key) => !known.includes(key))!;
    // The new window is not selected for us: open it from the window strip, as a user would.
    const windows = (await run.muxTopology(a)).sessions[0]!.windowOrder.length;
    await run.terminalTab(windows).click();
    const pane = run.keyedPane(inPaneKey);
    await run.awaitShell(pane, cwdName(a));
    const env = await run.env(pane, 'a-inpane-window');
    expectNoCallbackVariables(run, env);
    const bare = await run.cli(pane, ['open', 'README.md']);
    expect(bare.rc).toBe(127);
  });

  test("B's pane, created after A started the daemon, opens into B only", async () => {
    b = await run.addProject(b.label, b.root, true);
    await run.expectActiveProject(b);
    const pane = await run.firstTerminalPane(b);
    const bKey = pane.name;
    await run.awaitShell(pane, cwdName(b));
    const env = await run.env(pane, 'b-root');
    expect(expectOwnValues(run, env, b), 'a socket per project').not.toBe(sockA);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY']).toBe(bKey);

    const result = await run.cli(pane, ['open', 'b-only.md']);
    expect(result).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([`${b.root}/b-only.md`]);
    await run.expectTerminalFocused();

    await run.activate(a);
    await run.expectTabs([
      `${a.root}/README.md`,
      `${a.root}/docs/plan.md`,
      `${a.root}/notes/todo.md`,
    ]);
  });

  test('paths: a linked worktree, a symlinked directory and an external file', async () => {
    await run.activate(a);
    // A's first window holds its root pane (the last window shown is the in-pane one). The
    // window's selected pane may be another of its panes (the Cmd+D split): select the root.
    await run.terminalTab(1).click();
    await selectPane(a, rootKey);
    const pane = run.keyedPane(rootKey);
    await run.awaitShell(pane, cwdName(a));
    // A linked worktree of A (a sibling directory), a symlink to A's docs, a file outside A.
    const worktree = join(run.projectsDir, 'linked-wt');
    git(a.root, 'worktree', 'add', '-b', 'wt-branch', worktree);
    writeFileSync(join(worktree, 'wt-only.md'), '# only in the worktree\n');
    symlinkSync(join(a.root, 'docs'), join(a.root, 'linkdocs'));
    const outside = join(run.base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'note.md'), '# outside\n');
    const canonicalWorktree = realpathSync(worktree);

    // The same relative name in two worktrees is two tabs; a worktree-only file opens with
    // that worktree in its identity. (Reached through the /tmp symlink: the tab uses the
    // canonical path.)
    for (const file of [join(worktree, 'wt-only.md'), join(worktree, 'README.md')]) {
      expect(await run.cli(pane, ['open', file])).toMatchObject({ rc: 0, stderr: '' });
    }
    const expected = [
      `${a.root}/README.md`,
      `${a.root}/docs/plan.md`,
      `${a.root}/notes/todo.md`,
      `${canonicalWorktree}/wt-only.md`,
      `${canonicalWorktree}/README.md`,
    ];
    await run.expectTabs(expected);

    // A symlinked directory resolves to the file's real tab: nothing new opens.
    expect(await run.cli(pane, ['open', 'linkdocs/plan.md'])).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs(expected);

    // A path outside every worktree opens as an external file, in its logical form.
    const logicalOutside = join(outside, 'note.md');
    expect(await run.cli(pane, ['open', logicalOutside])).toMatchObject({ rc: 0, stderr: '' });
    expect(await run.tabTitles()).toContain(logicalOutside);
  });

  test('a stale or a missing socket in the environment fails not-connected and changes nothing', async () => {
    const pane = run.keyedPane(rootKey);
    const tabs = await run.tabTitles();
    const stale = run.makeStaleSocket('stale');
    const staleRun = await run.cli(
      pane,
      ['open', 'README.md'],
      `COCKPIT_CALLBACK_SOCK=${shellQuote(stale)} "$COCKPIT_CLI"`,
    );
    expect(staleRun.rc, 'not connected').toBe(3);
    expect(staleRun.seconds).toBeLessThanOrEqual(5);
    expect(staleRun.stderr).toContain('connection refused');
    const missing = await run.cli(
      pane,
      ['open', 'README.md'],
      'COCKPIT_CALLBACK_SOCK=/nonexistent/ac-cb.sock "$COCKPIT_CLI"',
    );
    expect(missing.rc).toBe(3);
    expect(missing.stderr).toContain('no such socket');
    // No UI change (the open is asynchronous: give a wrongly accepted one time to land).
    await run.page.waitForTimeout(1_000);
    expect(await run.tabTitles()).toEqual(tabs);
  });
});

test.describe.serial('scenario 19: relaunch with the mux daemon alive (cockpit-mux)', () => {
  let run: CallbackRun;
  let a: Project;
  let b: Project;
  let envA: PaneEnv;
  let envB: PaneEnv;
  let daemon: number[] = [];
  const marker = `survivor-${Date.now().toString(36)}`;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    // The mux daemon must outlive the app: no COCKPIT_MUX_EPHEMERAL (the daemon is detached
    // and has no owner pipe), and an explicit cleanup in the harness's teardown.
    run = new CallbackRun({
      name: 'mrs',
      backend: 'cockpit-mux',
      profile: 'spaced',
      persistent: true,
    });
    const rootA = run.makeProject('project-a', { 'README.md': README, 'docs/plan.md': '# plan\n' });
    const rootB = run.makeProject('project-b', { 'b-only.md': '# only in B\n' });
    await run.launch();
    a = await run.openFirstProject('Project A', rootA);
    b = { id: '', label: 'Project B', root: rootB };
  });

  test.afterAll(async () => {
    await run?.teardown();
  });

  /** The only pane of `project`, once the mux reports it. */
  const onlyPane = async (project: Project): Promise<ReturnType<CallbackRun['keyedPane']>> => {
    let key = '';
    await expect
      .poll(
        async () => {
          const panes = await run.muxPanes(project);
          key = panes[0]?.key ?? '';
          return panes.length;
        },
        { timeout: 30_000 },
      )
      .toBe(1);
    return run.keyedPane(key);
  };

  test('launch 1: both projects have a live pane with the variables, A is active', async () => {
    const paneA = await run.firstTerminalPane(a);
    await run.awaitShell(paneA, basename(a.root));
    await run.shell(paneA, `PRE_RESTART=${marker}-a; export PRE_RESTART`);
    envA = await run.env(paneA, 'a-before');
    expectOwnValues(run, envA, a);
    expect(await run.cli(paneA, ['open', 'README.md'])).toMatchObject({ rc: 0, stderr: '' });

    b = await run.addProject(b.label, b.root, true);
    await run.expectActiveProject(b);
    const paneB = await run.firstTerminalPane(b);
    await run.awaitShell(paneB, basename(b.root));
    await run.shell(paneB, `PRE_RESTART=${marker}-b; export PRE_RESTART`);
    envB = await run.env(paneB, 'b-before');
    expectOwnValues(run, envB, b);

    await run.activate(a); // the project that is active when the app quits
    daemon = run.muxDaemonPids();
    expect(daemon, 'one daemon serves both projects').toHaveLength(1);
  });

  test('the app quits: the daemon and both shells survive, the sockets are gone', async () => {
    await run.quit();
    expect(run.muxDaemonPids(), 'the same daemon outlives the app').toEqual(daemon);
    for (const env of [envA, envB]) {
      expect(
        existsSync(env.vars['COCKPIT_CALLBACK_SOCK']!),
        'the listener unlinked its socket',
      ).toBe(false);
      // The environment a surviving pane has, with nobody to answer (the pane itself cannot
      // be typed into without the app, so its CLI is run with its values from outside).
      const result = run.cliOutsidePane(env.vars, ['open', 'README.md']);
      expect(result.rc, 'not connected').toBe(3);
      expect(result.stderr).toContain('not connected to Agent Cockpit');
      expect(result.stderr).toContain('no such socket');
    }
  });

  test("relaunch: A's surviving shell works once A is re-activated; B stays not-connected until activated", async () => {
    await run.launch();
    await run.expectActiveProject(a);
    expect(run.muxDaemonPids(), 'the relaunched app attaches to the same daemon').toEqual(daemon);
    const paneA = await onlyPane(a);
    await run.awaitShell(paneA, basename(a.root));

    // The very same shell, with exactly the environment it had.
    await run.shell(paneA, 'echo pre=$PRE_RESTART');
    await expect(paneA.rows).toContainText(`pre=${marker}-a`);
    const again = await run.env(paneA, 'a-after');
    expect(again.pid, 'the same shell survived').toBe(envA.pid);
    expect(again.vars, 'its environment is unchanged').toEqual(envA.vars);
    expect(lstatSync(envA.vars['COCKPIT_CALLBACK_SOCK']!).isSocket()).toBe(true);

    expect(await run.cli(paneA, ['open', 'docs/plan.md'])).toMatchObject({ rc: 0, stderr: '' });
    expect(await run.tabTitles()).toContain(`${a.root}/docs/plan.md`);
    await run.expectTerminalFocused();

    // B has not been activated in this run of the app: no session, no listener, no socket.
    expect(existsSync(envB.vars['COCKPIT_CALLBACK_SOCK']!), 'lazy: B has no listener yet').toBe(
      false,
    );
    const before = run.cliOutsidePane(envB.vars, ['open', 'b-only.md']);
    expect(before.rc).toBe(3);
    expect(before.stderr).toContain('not connected to Agent Cockpit');

    await run.activate(b);
    await expect
      .poll(() => existsSync(envB.vars['COCKPIT_CALLBACK_SOCK']!), { timeout: 20_000 })
      .toBe(true);
    const paneB = await onlyPane(b);
    await run.awaitShell(paneB, basename(b.root));
    await run.shell(paneB, 'echo pre=$PRE_RESTART');
    await expect(paneB.rows).toContainText(`pre=${marker}-b`);
    expect(await run.cli(paneB, ['open', 'b-only.md'])).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([`${b.root}/b-only.md`]);
  });

  test('a NEW split after the relaunch has the variables with a key of its own', async () => {
    await run.activate(a);
    const paneA = await onlyPane(a);
    const known = (await run.muxPanes(a)).map((pane) => pane.key);
    await paneA.input.focus();
    await run.page.keyboard.press('ControlOrMeta+d');
    let key = '';
    await expect
      .poll(
        async () => {
          key =
            (await run.muxPanes(a)).map((pane) => pane.key).find((k) => !known.includes(k)) ?? '';
          return key;
        },
        { timeout: 30_000 },
      )
      .not.toBe('');
    const pane = run.keyedPane(key);
    await run.awaitShell(pane, basename(a.root));
    const env = await run.env(pane, 'a-split-after');
    expect(env.vars['COCKPIT_CALLBACK_SOCK']).toBe(envA.vars['COCKPIT_CALLBACK_SOCK']);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY']).toBe(key);
    expect(await run.cli(pane, ['open', 'README.md'])).toMatchObject({ rc: 0, stderr: '' });
  });
});

/**
 * `deterministicSessionNames` is retired (it named shared sessions of the retired backend): a profile that stored it
 * on changes nothing for the mux, whose sessions are namespaced by the project id.
 */
test.describe.serial('scenario 20: deterministicSessionNames on does not gate the mux', () => {
  let run: CallbackRun;
  let a: Project;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    run = new CallbackRun({
      name: 'dnm',
      backend: 'cockpit-mux',
      profile: 'spaced',
      settings: { deterministicSessionNames: true },
    });
    const root = run.makeProject('project-a', { 'README.md': README });
    await run.launch();
    a = await run.openFirstProject('Project A', root);
  });

  test.afterAll(async () => {
    await run?.teardown();
  });

  test('mux sessions are namespaced by the project id, so injection stays on and open works', async () => {
    const pane = await run.firstTerminalPane(a);
    const key = pane.name;
    await run.awaitShell(pane, basename(a.root));
    const env = await run.env(pane, 'mux-det');
    expectOwnValues(run, env, a);
    expect(env.vars['COCKPIT_CALLBACK_MUX_KEY']).toBe(key);
    expect(await run.cli(pane, ['open', 'README.md'])).toMatchObject({ rc: 0, stderr: '' });
    await run.expectTabs([`${a.root}/README.md`]);
  });
});
