#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processTable, waitFor } from './lib/process-table.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'agent-cockpit-isolated-guardian-test-'));
const profileRoot = join(testRoot, 'agent-cockpit-isolated-test-profile');
const buildRoot = join(testRoot, 'isolated-current-test-build');
mkdirSync(profileRoot);
mkdirSync(buildRoot);
const readyFile = join(testRoot, 'child.pid');
const controller = spawn(
  process.execPath,
  [
    '-e',
    "const {spawn,execFileSync}=require('node:child_process');const fs=require('node:fs');const owner=execFileSync('ps',['-o','lstart=','-p',String(process.pid)],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).replace(/\\n$/,'');spawn(process.execPath,[process.argv[1],process.argv[2],process.argv[3],String(process.pid),owner],{stdio:'ignore'});const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)','--',process.argv[2]],{stdio:'ignore'});fs.writeFileSync(process.argv[4],String(child.pid));setInterval(()=>{},1000)",
    join(root, 'scripts/start-isolated-run-guardian.mjs'),
    profileRoot,
    buildRoot,
    readyFile,
  ],
  { cwd: root, detached: true, stdio: 'ignore' },
);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const idle = (...argv) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', ...argv], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
};
const alive = (pid) => processTable().some((entry) => entry.pid === pid && !entry.state.startsWith('Z'));
// Signal only a process this script spawned, through its own handle: once Node has seen it exit the handle sends
// nothing, so a pid the system reused for something else is never signalled.
const killOwned = (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
};
// A daemon of the run: not a descendant of the owner, tied to the run only by the profile path in its
// command line (as the run's mux daemon is, by its home).
const daemon = idle('--home', join(profileRoot, 'mux-home'));
// A process outside the run: nothing of the run in its command line, and not a descendant of the owner.
const bystander = idle('--home', join(testRoot, 'another-home'));

try {
  if (!(await waitFor(() => existsSync(readyFile), 5_000)))
    throw new Error('isolated-run guardian fixture did not start its child');
  const childPid = Number(readFileSync(readyFile, 'utf8'));
  // The owner is alive: the guardian must see it (its start value is passed as
  // ps prints it, padding included) and leave the child and the roots alone.
  await delay(1_500);
  if (
    !existsSync(profileRoot) ||
    !existsSync(buildRoot) ||
    !alive(childPid) ||
    !alive(daemon.pid)
  )
    throw new Error('isolated-run guardian cleaned up while its owner was still alive');
  if (!controller.kill('SIGKILL')) throw new Error('could not signal the fixture controller');

  const cleaned = await waitFor(() => {
    return !alive(childPid) && !existsSync(profileRoot) && !existsSync(buildRoot);
  }, 8_000);
  if (!cleaned) throw new Error('isolated-run guardian did not reap the child and temporary roots');
  if (alive(daemon.pid)) throw new Error(`the run's daemon ${daemon.pid} survived guardian cleanup`);
  if (!alive(bystander.pid)) throw new Error('isolated-run guardian signalled a process outside its run');
  console.log(
    'Isolated-run guardian regression passed: SIGKILL reaped the child, the daemon of the run and the temporary roots, and left a process outside the run alone.',
  );
} finally {
  for (const child of [controller, daemon, bystander]) killOwned(child);
  if (!existsSync(profileRoot) && !existsSync(buildRoot))
    rmSync(testRoot, { recursive: true, force: true });
}
