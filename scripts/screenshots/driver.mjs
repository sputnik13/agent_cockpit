// One driver for the app-launching screenshot and verify scripts: launch, add a project, record results, close and
// clean up. Everything runs through isolatedRun.mjs, so every script gets the same scrubbed environment (nothing
// ELECTRON_*/AC_*/COCKPIT_* inherited), a private mux home, a private profile, and a cleanup that stops only
// processes naming this run's mux home and removes only directories this driver made.
import { _electron as electron } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeMuxHome, isolatedEnv, stopMux } from './isolatedRun.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MAIN = join(ROOT, 'out', 'main', 'index.js');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A run: a private mux home and a profile directory. `userDataDir` may be passed when the caller owns the directory
 * (for example inside its own temp tree); otherwise the driver makes one and removes it in {@link cleanup}.
 */
export function createRun(label, { userDataDir } = {}) {
  if (userDataDir !== undefined && (typeof userDataDir !== 'string' || userDataDir === '' || !isAbsolute(userDataDir))) {
    throw new Error(`createRun: userDataDir must be a non-empty absolute path, got ${JSON.stringify(userDataDir)}`);
  }
  const ownsProfile = userDataDir === undefined;
  return {
    muxHome: makeMuxHome(label),
    userDataDir: ownsProfile ? mkdtempSync(join(tmpdir(), `agent-cockpit-${label}-`)) : userDataDir,
    ownsProfile,
  };
}

/**
 * Launch the built app headless against the run's profile and mux home. `timeout` sets the page's default timeout
 * (omit to keep Playwright's); `onWindow(win)` runs before the load wait. Returns the Electron app and its first window, loaded.
 */
export async function launchApp(run, { timeout, onWindow } = {}) {
  const app = await electron.launch({
    args: [MAIN, '--headless', `--user-data-dir=${run.userDataDir}`],
    env: isolatedEnv(run.muxHome),
  });
  const win = await app.firstWindow();
  if (timeout !== undefined) win.setDefaultTimeout(timeout);
  onWindow?.(win); // listeners attach before the load, so boot-time page errors are seen
  await win.waitForLoadState('domcontentloaded');
  return { app, win };
}

/** Add one project through the real IPC, make it active, reload so the renderer re-hydrates, and let panels load. */
export async function addProject(win, { label, connection, settleMs = 5000, settings } = {}) {
  await win.evaluate(
    async ({ connection, label, settings }) => {
      if (settings) await window.api.settings.set(settings);
      const p = await window.api.projects.add({ label, connection });
      await window.api.projects.activate(p.id);
    },
    { connection, label, settings },
  );
  await win.reload();
  await win.waitForLoadState('domcontentloaded');
  await sleep(settleMs);
}

/** Close the app without blocking on a teardown that can hang. */
export async function closeApp(app, waitMs = 3000) {
  await Promise.race([app.close().catch(() => {}), sleep(waitMs)]);
}

/**
 * A result recorder. `record(name, pass, detail)` prints `PASS|FAIL  <tag><name> — <detail>` and keeps the result.
 */
export function createRecorder({ tag = '' } = {}) {
  const results = [];
  const record = (name, pass, detail = '') => {
    results.push({ name, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${tag}${name}${detail ? ` — ${detail}` : ''}`);
  };
  return { results, record, allPass: () => results.every((r) => r.pass) };
}

/** Stop only this run's mux daemon (and remove its mux home), keeping the profile: a restart on the same profile. */
export async function stopDaemon(run) {
  await stopMux(run.muxHome);
}

/** Stop this run's mux daemon and remove its mux home and (when the driver made it) its profile. Safe to call twice. */
export async function cleanup(run) {
  await stopMux(run.muxHome).catch(() => {});
  // A just-stopped app can still be writing its profile (ENOTEMPTY): retry, and never fail a passing run over it.
  if (run.ownsProfile) {
    try {
      rmSync(run.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`cleanup: could not remove ${run.userDataDir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
