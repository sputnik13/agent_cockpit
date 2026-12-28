/**
 * Naming projects and giving them windows, in the BUILT app under Cockpit mux (FR-23, FR-22):
 * a project tab renamed by a double-click; a remote project renamed in Manage projects keeps its
 * name across a restart; a new project is created with a name and a folder in one dialog and opens with its
 * first tab, and Manage projects lists its project folder; a
 * project with a home and no tabs offers New terminal in another folder…; a terminal window moves into a project
 * homed on another host and shows there as that project's window on this computer.
 *
 * Everything the run touches is owned by it (`CallbackRun`: profile, HOME, mux home;
 * ephemeral daemons). The remote project's address is a loopback port nothing listens
 * on, so no host is ever contacted: its home stays "could not connect" while the moved window,
 * which runs on this computer, works.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CallbackRun, type Project } from './support/callbackRun';

const projectTabs = (page: Page) => page.getByRole('tablist', { name: 'Projects' }).getByRole('tab');
const stripTabs = (page: Page) => page.locator('[data-tab-type]:visible');

test.describe.serial('project names and first windows (Cockpit mux)', () => {
  let run: CallbackRun;
  let alpha: Project;
  let betaRoot = '';

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    run = new CallbackRun({ name: 'names', backend: 'cockpit-mux', profile: 'spaced' });
    const alphaRoot = run.makeProject('alpha', { 'README.md': '# alpha\n' });
    betaRoot = run.makeProject('beta', { 'README.md': '# beta\n' });
    await run.launch();
    alpha = await run.addProject('alpha', alphaRoot, true);
    await run.page.reload();
    await run.page.waitForLoadState('domcontentloaded');
  });

  test.afterAll(async () => {
    await run?.teardown();
  });

  test('an empty project offers New agent… and New terminal in another folder… beside New terminal', async () => {
    const empty = run.page.locator('[data-empty-strip]');
    await expect(empty.getByRole('button', { name: 'New terminal', exact: true })).toBeVisible();
    await expect(empty.getByRole('button', { name: 'New agent…' })).toBeVisible();
    await expect(empty.getByRole('button', { name: 'New terminal in another folder…' })).toBeVisible();
  });

  test('a double-click on a project tab renames it', async () => {
    const page = run.page;
    await projectTabs(page).filter({ hasText: alpha.label }).dblclick();
    const dialog = page.getByRole('dialog', { name: /Rename/ });
    await dialog.getByLabel('Name').fill('Alpha work');
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await expect(dialog).toBeHidden();
    await expect(projectTabs(page).filter({ hasText: 'Alpha work' })).toHaveCount(1);
  });

  test('a remote project is renamed in Manage projects', async () => {
    const page = run.page;
    await page.evaluate(async () => {
      const api = (window as unknown as { api: { projects: { add: (p: unknown) => Promise<unknown> } } }).api;
      await api.projects.add({
        label: 'rproj',
        connection: { kind: 'remote', host: '127.0.0.1', user: 'nobody', port: 1, remotePath: '/srv/rproj' },
      });
    });
    await expect(projectTabs(page).filter({ hasText: 'rproj' })).toHaveCount(1);
    await page.getByRole('button', { name: 'Manage projects' }).click();
    await page.getByRole('button', { name: 'Rename rproj' }).click();
    const dialog = page.getByRole('dialog', { name: /Rename/ });
    await dialog.getByLabel('Name').fill('Build box');
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'Manage projects' }).getByText('Build box')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('a new project takes a name and a folder in one dialog and opens with its first tab', async () => {
    const page = run.page;
    await page.getByRole('button', { name: 'Manage projects' }).click();
    await page.getByRole('button', { name: 'New project…' }).click();
    const create = page.getByRole('dialog', { name: 'New project' });
    await create.getByRole('textbox', { name: /Name/ }).fill('gamma');
    const folder = create.getByRole('combobox', { name: 'Folder' });
    // A folder that is not there keeps Create off, with the reason.
    await folder.fill(`${betaRoot}-missing`);
    await expect(create.locator('[data-folder-check="refused"]')).toBeVisible();
    await expect(create.getByRole('button', { name: 'Create project' })).toBeDisabled();
    await folder.fill(betaRoot);
    await expect(create.locator('[data-folder-check="ok"]')).toBeVisible();
    await create.getByRole('button', { name: 'Create project' }).click();
    // Main placed the project and created its terminal: the project is shown, with no dialog left open.
    await expect(create).toBeHidden({ timeout: 30_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(projectTabs(page).filter({ hasText: 'gamma' })).toHaveCount(1);
    await expect(projectTabs(page).filter({ hasText: 'gamma' })).toHaveAttribute('aria-selected', 'true');
    await expect(stripTabs(page)).toHaveCount(1, { timeout: 30_000 });
    // Manage projects lists the folder as gamma's project folder.
    await page.getByRole('button', { name: 'Manage projects' }).click();
    const row = page.locator('[data-manage-project]').filter({ hasText: 'gamma' });
    await expect(row.locator('[data-project-folder]')).toHaveCount(1);
    await expect(row.locator('[data-folder]').first()).toContainText('beta');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('a new project that is cancelled after its first tab was refused leaves no project behind', async () => {
    const page = run.page;
    const before = await page.evaluate(async () => {
      const api = (window as unknown as { api: { projects: { list(): Promise<unknown[]> }; windows: { listNameOnlyProjects(): Promise<unknown[]> } } }).api;
      return { listed: (await api.projects.list()).length, named: (await api.windows.listNameOnlyProjects()).length };
    });
    await page.getByRole('button', { name: 'Add project' }).click();
    await page.getByRole('menuitem', { name: /^New project…/ }).click();
    const create = page.getByRole('dialog', { name: 'New project' });
    await create.getByRole('textbox', { name: /Name/ }).fill('delta');
    const folder = create.getByRole('combobox', { name: 'Folder' });
    // The folder is there for the check and removed before Create, so main refuses the first tab
    // (the folder is under the run's own project directory).
    const gone = join(betaRoot, 'gone-soon');
    mkdirSync(gone);
    await folder.fill(gone);
    await expect(create.locator('[data-folder-check="ok"]')).toBeVisible();
    rmSync(gone, { recursive: true });
    await create.getByRole('button', { name: 'Create project' }).click();
    await expect(create.getByRole('alert')).toBeVisible({ timeout: 30_000 });
    await expect(projectTabs(page).filter({ hasText: 'delta' })).toHaveCount(0);
    await create.getByRole('button', { name: 'Cancel' }).click();
    await expect(create).toBeHidden();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const api = (window as unknown as { api: { projects: { list(): Promise<unknown[]> }; windows: { listNameOnlyProjects(): Promise<unknown[]> } } }).api;
          return { listed: (await api.projects.list()).length, named: (await api.windows.listNameOnlyProjects()).length };
        }),
      )
      .toEqual(before);
  });

  test('a terminal window moves into a project homed on another host', async () => {
    const page = run.page;
    await projectTabs(page).filter({ hasText: 'Alpha work' }).click();
    await page.locator('[data-empty-strip]').getByRole('button', { name: 'New terminal', exact: true }).click();
    await expect(stripTabs(page)).toHaveCount(1, { timeout: 30_000 });
    // The item is offered once the host lists the new window; until then it is disabled with the reason.
    // The strip re-renders while the new window settles, which can close an open menu: open it again until the
    // click lands.
    const item = page.getByRole('menuitem', { name: /Move to project/ });
    await expect(async () => {
      if (!(await item.isVisible())) await stripTabs(page).first().click({ button: 'right', timeout: 2_000 });
      expect(await item.getAttribute('data-disabled', { timeout: 2_000 })).toBeNull();
      await item.click({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    const dialog = page.getByRole('dialog', { name: /Move/ });
    const target = dialog.getByRole('radio', { name: /Build box/ });
    await expect(target).toBeEnabled();
    await target.click();
    await dialog.getByRole('button', { name: /^Move/ }).click();
    await expect(dialog).toBeHidden();
    await projectTabs(page).filter({ hasText: 'Build box' }).click();
    // The window runs on this computer, so it works although the project's home cannot connect.
    await expect(stripTabs(page)).toHaveCount(1, { timeout: 30_000 });
    await expect(stripTabs(page).first()).toContainText('loc');
  });

  test('the names stay across a restart', async () => {
    await run.quit();
    await run.launch();
    const page = run.page;
    await expect(projectTabs(page).filter({ hasText: 'Alpha work' })).toHaveCount(1);
    await expect(projectTabs(page).filter({ hasText: 'Build box' })).toHaveCount(1);
    await expect(projectTabs(page).filter({ hasText: 'gamma' })).toHaveCount(1);
  });
});
