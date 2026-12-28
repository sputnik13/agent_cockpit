#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { persistResources } from './dev-persist.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'agent-cockpit-dev-supervisor-test-'));
const packageMetadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (packageMetadata.name !== 'agent-cockpit' || packageMetadata.productName !== undefined)
  throw new Error('normal development must retain its historical agent-cockpit profile identity');
if (
  !/^productName:\s*Agent Cockpit\s*$/m.test(
    readFileSync(join(root, 'electron-builder.yml'), 'utf8'),
  )
)
  throw new Error('packaged Electron product name must remain unchanged');
const resourceVariables = ['AC_ISOLATED_RUN', 'COCKPIT_MUX_EPHEMERAL', 'COCKPIT_MUX_HOME'];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await delay(25);
  }
  return predicate();
}

async function runScenario(isolated, stopWhenAppExits = false, persistDir = null) {
  const scenarioRoot = join(
    testRoot,
    persistDir ? 'persist' : stopWhenAppExits ? 'app-exit' : isolated ? 'isolated' : 'normal',
  );
  mkdirSync(scenarioRoot);
  const readyFile = join(scenarioRoot, 'ready');
  const childPidFile = join(scenarioRoot, 'child.pid');
  const runRootFile = join(scenarioRoot, 'run-root');
  const launchFile = join(scenarioRoot, 'launch.json');
  const args = [join(root, 'scripts/run-dev.mjs'), '--self-test-supervisor'];
  if (stopWhenAppExits) args.push('--self-test-app-exit');
  if (isolated) args.push('--isolated');
  if (persistDir) args.push('--persist', persistDir);
  const childEnv = { ...process.env };
  for (const key of resourceVariables) delete childEnv[key];
  delete childEnv.AC_DEV_DEBUG_PORT;
  // The caller may itself be the dev app (REMOTE_DEBUGGING_PORT=9222 reaches its panes): no launch may inherit it.
  childEnv.REMOTE_DEBUGGING_PORT = '9222';
  // A stray isolation marker in the caller's environment: only an ephemeral isolated launch may carry one.
  if (!isolated || persistDir) childEnv.AC_ISOLATED_RUN = '1';
  Object.assign(childEnv, {
    AC_DEV_TEST_READY_FILE: readyFile,
    AC_DEV_TEST_CHILD_PID: childPidFile,
    AC_DEV_TEST_ROOT_FILE: runRootFile,
    AC_DEV_TEST_LAUNCH_FILE: launchFile,
  });
  const controller = spawn(process.execPath, args, {
    cwd: root,
    env: childEnv,
    detached: true,
    stdio: 'inherit',
  });
  let childPid;
  let runRoot;
  try {
    if (
      !(await waitFor(
        () =>
          existsSync(readyFile) &&
          existsSync(childPidFile) &&
          existsSync(runRootFile) &&
          existsSync(launchFile),
        10_000,
      ))
    ) {
      throw new Error(`dev supervisor ${isolated ? 'isolated' : 'normal'} self-test did not start`);
    }
    const launch = JSON.parse(readFileSync(launchFile, 'utf8'));
    childPid = Number(readFileSync(childPidFile, 'utf8'));
    runRoot = readFileSync(runRootFile, 'utf8');
    if (persistDir) {
      const kept = persistResources(persistDir);
      if (!launch.commandArgs.includes(`--user-data-dir=${kept.profile}`))
        throw new Error('persistent dev launch did not receive its kept profile');
      if (launch.environment.COCKPIT_MUX_HOME !== kept.muxHome)
        throw new Error('persistent dev launch did not receive its kept mux home');
      if (launch.environment.COCKPIT_MUX_EPHEMERAL)
        throw new Error('persistent dev launch must not end its sessions on quit');
      if (launch.environment.AC_ISOLATED_RUN !== null)
        throw new Error('persistent dev launch must not be marked an isolated run');
    } else if (isolated) {
      if (launch.commandArgs.includes('--remoteDebuggingPort'))
        throw new Error('isolated dev launch must not open a debug port unless asked');
      if (launch.environment.REMOTE_DEBUGGING_PORT !== null)
        throw new Error('isolated dev launch inherited the real dev app\'s REMOTE_DEBUGGING_PORT');
      if (!launch.commandArgs.some((arg) => arg.startsWith('--user-data-dir=')))
        throw new Error('isolated dev launch did not receive a temporary user-data directory');
      if (launch.environment.COCKPIT_MUX_EPHEMERAL !== '1')
        throw new Error('isolated dev launch did not enable ephemeral session cleanup');
      if (launch.environment.AC_ISOLATED_RUN !== '1')
        throw new Error('isolated dev launch was not marked an isolated run');
      if (launch.environment.COCKPIT_MUX_HOME !== join(runRoot, 'mux-home'))
        throw new Error(
          `isolated dev mux home was ${launch.environment.COCKPIT_MUX_HOME}; expected ${join(runRoot, 'mux-home')}`,
        );
    } else {
      const portAt = launch.commandArgs.indexOf('--remoteDebuggingPort');
      if (portAt < 0 || launch.commandArgs[portAt + 1] !== '9222')
        throw new Error('normal dev launch must open the debug port 9222');
      if (launch.environment.REMOTE_DEBUGGING_PORT !== null)
        throw new Error('normal dev launch must set the port only through its flag, never inherit it');
      if (launch.commandArgs.some((arg) => arg.startsWith('--user-data-dir=')))
        throw new Error('normal dev launch must not override Electron userData');
      if (resourceVariables.some((key) => launch.environment[key] !== null))
        throw new Error('normal dev launch must inherit default persistent session resources');
    }

    if (stopWhenAppExits) {
      const controllerExited = await waitFor(() => controller.exitCode !== null, 10_000);
      if (!controllerExited)
        throw new Error('dev supervisor remained alive after the simulated Electron app exited');
      if (controller.exitCode !== 0)
        throw new Error(`dev supervisor exited with ${controller.exitCode} after app quit`);
    } else {
      process.kill(controller.pid, 'SIGKILL');
    }
    const childWasReaped = await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    }, 5_000);
    if (!childWasReaped)
      throw new Error(`dev child process ${childPid} survived controller SIGKILL`);
    if (!(await waitFor(() => !existsSync(runRoot), 5_000)))
      throw new Error(`dev supervisor temporary root ${runRoot} survived guardian cleanup`);
  } finally {
    if (controller.exitCode === null) controller.kill('SIGKILL');
    if (childPid) {
      await waitFor(() => {
        try {
          process.kill(childPid, 0);
          return false;
        } catch (error) {
          return error.code === 'ESRCH';
        }
      }, 5_000);
    }
    if (runRoot) await waitFor(() => !existsSync(runRoot), 5_000);
  }
}

try {
  const launcherOutput = join(testRoot, 'launcher-output');
  execFileSync(join(root, 'bin/make-dev-app'), [launcherOutput], { stdio: 'pipe' });
  const launcher = join(launcherOutput, 'Agent Cockpit (Dev).app');
  const launcherPlist = readFileSync(join(launcher, 'Contents/Info.plist'), 'utf8');
  if (!/<key>LSUIElement<\/key>\s*<true\/>/.test(launcherPlist))
    throw new Error('generated dev launcher must stay out of the Dock');
  const launcherScript = readFileSync(join(launcher, 'Contents/MacOS/launch'), 'utf8');
  if (!launcherScript.includes('exec npm run dev'))
    throw new Error('generated dev launcher must continue to run the normal dev command');

  await runScenario(false);
  await runScenario(true);
  await runScenario(false, true);
  // Whatever is not understood is refused. `--self-test-supervisor` keeps Electron
  // out even if it were not: nothing here can launch on a real profile.
  const stray = join(testRoot, 'stray');
  const refused = [
    [['--persist', stray]],
    [['--cleanup', stray]],
    [[`--persist=${stray}`]],
    [['--isolated', `--cleanup=${stray}`]],
    [['--isolate']],
    [['--isolated', '--persit', stray]],
    [[stray]],
    [['--isolated', stray]],
    // What `npm run dev[:isolated] --persist <dir>` leaves behind.
    [[stray], { npm_config_persist: 'true' }],
    [[], { npm_config_persist: stray }],
    [['--isolated', stray], { npm_config_cleanup: 'true' }],
    [[], { npm_config_isolated: 'true' }],
  ];
  const cleanEnv = { ...process.env, AC_DEV_TEST_CHILD_PID: join(testRoot, 'stray.pid') };
  for (const name of ['persist', 'cleanup', 'isolated']) delete cleanEnv[`npm_config_${name}`];
  for (const [flags, env = {}] of refused) {
    const run = spawnSync(process.execPath, [join(root, 'scripts/run-dev.mjs'), '--self-test-supervisor', '--self-test-app-exit', ...flags], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...cleanEnv, ...env },
    });
    if (run.status !== 2 || !run.stderr.includes('--isolated'))
      throw new Error(`run-dev accepted ${JSON.stringify([flags, env])} (status ${run.status})`);
  }
  // Short enough for agent sockets, and not under a temporary directory an agent may write.
  // Only the directory made here is removed.
  const kept = mkdtempSync(join(homedir(), '.acp-'));
  try {
    await runScenario(true, false, kept);
    if (!existsSync(persistResources(kept).profile)) throw new Error('persistent profile was removed on exit');
    execFileSync(process.execPath, [join(root, 'scripts/run-dev.mjs'), '--isolated', '--cleanup', kept]);
    if (existsSync(kept)) throw new Error('cleanup left the persistent directory behind');
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }
  console.log(
    'Dev supervisor tests passed: launcher is Dock-hidden; normal launches preserve default resources; isolated launches clean unique resources; app quit and controller SIGKILL both reap supervised processes.',
  );
} finally {
  rmSync(testRoot, { recursive: true, force: true });
}
