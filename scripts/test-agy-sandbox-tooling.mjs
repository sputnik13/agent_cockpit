#!/usr/bin/env node
// Stand-in tests of the confinement parts of the opt-in agy tooling (scripts/agy-acp-lib.mjs and the profile
// template). They never run agy: every sandboxed process is a system binary (dd, ln, mv, nc, kill, id, ...) under
// a profile rendered by renderProfile() with that binary in agy's place. No network beyond the loopback nc
// listeners each test starts itself, and sandboxed connects to closed loopback ports (40000..40031, leaving out
// any a listener of this account holds), which the profile refuses before anything is sent. No account, no real
// profile, no scan of other listeners. macOS only. A stand-in that must be a unique executable (the escaped-process
// tests) is an ad-hoc-signed copy of /bin/sleep in a throwaway directory under the repository's tmp/.
//
//   node --test scripts/test-agy-sandbox-tooling.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  Acp,
  CONFINED_MAX_TIMEOUT_MS,
  ProcessAudit,
  SANDBOX_EXEC,
  SKIP_FLAG,
  accountHome,
  agyEnv,
  assertNoLinkInWork,
  checkHomes,
  checkWork,
  confinedDd,
  confinedList,
  fileIdentity,
  isLoopbackName,
  isShapeA,
  networkRules,
  listInWork,
  lstartMs,
  makeCleanup,
  makeRunDirs,
  openControlFile,
  parseLsofInet,
  parseLsofText,
  parsePs,
  printable,
  readInWork,
  removeTree,
  renderProfile,
  resolveAgy,
  signinChoice,
  sleep,
  writeControlFile,
  writeInWork,
  writeNewFile,
} from './agy-acp-lib.mjs';
import { ACTIONS, DATA_DIR, MODES, STAND_IN_SERVER, TOOL_PERMISSIONS, ap28Cases, buildFixtures, caseDirs, classifyOutcome, commandSignals, execDenials, inside as insideOf, parseArgs, startSettings, targetPath, writeInput } from './agy-acp-probe-ap28.mjs';

const mac = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
const repo = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const made = [];
after(() => {
  // removeTree: a test leaves immutable entries and 0500 directories behind on purpose.
  for (const d of made) removeTree(d);
});

/** A fresh work + control pair, and an outside directory (neither) holding a victim file. */
function dirs() {
  const { work, control } = makeRunDirs('agy-tooling-test-');
  const outside = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'agy-tooling-test-outside-')));
  made.push(work, control, outside);
  const victim = join(outside, 'victim.txt');
  writeFileSync(victim, 'ORIGINAL-SECRET\n');
  return { work, control, outside, victim };
}
/** The run's profile with a stand-in binary in agy's place, written to <control>. */
function profileWith(work, control, standIn, name = `profile-${Math.random().toString(16).slice(2)}.sb`) {
  const text = renderProfile({ work, control, agy: resolveAgy(standIn), port: 9 });
  return writeControlFile(control, name, text);
}
/** A profile whose L3 rule has `port` as the run's one outbound port. `extra`: more renderProfile options. */
function profileFor(work, control, standIn, { port = 9, ...extra } = {}) {
  return writeControlFile(control, `profile-${Math.random().toString(16).slice(2)}.sb`, renderProfile({ work, control, agy: resolveAgy(standIn), port, ...extra }));
}
const sandboxed = (profile, argv, opts = {}) => spawnSync(SANDBOX_EXEC, ['-f', profile, ...argv], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, ...opts });

// ---- B1: a symbolic link agy plants in <work> never makes the driver write or read outside it --------------
test('B1: a link planted by a sandboxed stand-in at the settings path does not redirect the driver write', { skip: !mac }, () => {
  const { work, control, victim } = dirs();
  const settingsDir = join(work, 'home', '.gemini', 'antigravity-cli');
  mkdirSync(settingsDir, { recursive: true });
  const settings = join(settingsDir, 'settings.json');
  // agy's part, played by ln under the run's own profile: plant a link to a file outside <work>.
  const ln = sandboxed(profileWith(work, control, '/bin/ln'), ['/bin/ln', '-s', victim, settings]);
  assert.equal(ln.status, 0, ln.stderr);
  assert.ok(lstatSync(settings).isSymbolicLink());
  // Layer 1: the no-link check refuses.
  assert.throws(() => writeInWork(work, settings, 'driver text\n'), /symbolic link/);
  // Layer 2, as if the link had been swapped in after the check: the confined dd is refused by the sandbox.
  assert.throws(() => confinedDd(work, `of=${settings}`, Buffer.from('driver text\n')), /confined \/bin\/dd/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
});

test('B1: a planted link to an outside DIRECTORY above the target does not redirect a write either', { skip: !mac }, () => {
  const { work, control, outside, victim } = dirs();
  mkdirSync(join(work, 'home'));
  const ln = sandboxed(profileWith(work, control, '/bin/ln'), ['/bin/ln', '-s', outside, join(work, 'home', '.gemini')]);
  assert.equal(ln.status, 0, ln.stderr);
  const target = join(work, 'home', '.gemini', 'victim.txt');
  assert.throws(() => writeInWork(work, target, 'x'), /symbolic link/);
  assert.throws(() => confinedDd(work, `of=${target}`, Buffer.from('x')), /confined \/bin\/dd/);
  assert.throws(() => confinedDd(work, `of=${join(work, 'home', '.gemini', 'new.txt')}`, Buffer.from('x')), /confined \/bin\/dd/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
  assert.ok(!existsSync(join(outside, 'new.txt')));
});

test('B1: a read-back through a planted link is refused by the no-link check, and the confined dd cannot read the outside file', { skip: !mac }, () => {
  const { work, victim } = dirs();
  const link = join(work, 'stderr-0.log');
  symlinkSync(victim, link);
  assert.throws(() => readInWork(work, link), /symbolic link/);
  assert.throws(() => confinedDd(work, `if=${link}`), /confined \/bin\/dd/);
  // A plain file in <work> reads and writes back normally (the positive control).
  const plain = join(work, 'plain.txt');
  writeInWork(work, plain, 'inside\n');
  assert.equal(readInWork(work, plain), 'inside\n');
  writeInWork(work, plain, 'shorter\n');
  assert.equal(readInWork(work, plain), 'shorter\n');
});

test('B1: the no-link check refuses paths outside <work> or not normalised', () => {
  const work = '/private/var/folders/x/work';
  assert.throws(() => assertNoLinkInWork(work, '/private/var/folders/x/other/f'), /inside the work directory/);
  assert.throws(() => assertNoLinkInWork(work, `${work}/a/../../escape`), /normalised/);
  assert.throws(() => assertNoLinkInWork(work, 'relative/f'), /normalised/);
});

test("B1: agy's stderr goes to a descriptor in <control>, never to a path in <work> (a planted link there is ignored)", { skip: !mac }, async () => {
  const { work, control, victim } = dirs();
  symlinkSync(victim, join(work, 'stderr-0.log')); // where the old tooling appended stderr
  mkdirSync(join(work, 'home'));
  mkdirSync(join(work, 'tmp'));
  // dd stands in for agy: `dd acp --disable-telemetry` writes an error to its stderr and exits.
  const a = new Acp({ bin: resolveAgy('/bin/dd'), profileFile: profileWith(work, control, '/bin/dd'), cwd: work, env: agyEnv({ home: join(work, 'home'), tmp: join(work, 'tmp') }), wire: () => {}, stderrFd: openControlFile(control, 'stderr-0.log') });
  for (let i = 0; i < 100 && !a.exited; i++) await sleep(50);
  assert.ok(a.exited, 'the stand-in did not exit');
  assert.match(readFileSync(join(control, 'stderr-0.log'), 'utf8'), /dd:/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
});

// ---- B2: the profile files live where the sandbox cannot write ---------------------------------------------
test('B2: a profile in <control> cannot be overwritten, truncated or moved by a stand-in under that profile', { skip: !mac }, () => {
  const { work, control } = dirs();
  const ddProfile = profileWith(work, control, '/bin/dd', 'profile-0.sb');
  const before = readFileSync(ddProfile, 'utf8');
  const overwrite = sandboxed(ddProfile, ['/bin/dd', 'if=/dev/zero', `of=${ddProfile}`, 'bs=1', 'count=16']);
  assert.notEqual(overwrite.status, 0);
  assert.match(overwrite.stderr, /not permitted/i);
  const fresh = sandboxed(ddProfile, ['/bin/dd', 'if=/dev/zero', `of=${join(control, 'planted.sb')}`, 'bs=1', 'count=1']);
  assert.notEqual(fresh.status, 0);
  const mvProfile = profileWith(work, control, '/bin/mv', 'profile-1.sb');
  const moved = sandboxed(mvProfile, ['/bin/mv', ddProfile, join(work, 'stolen.sb')]);
  assert.notEqual(moved.status, 0);
  assert.equal(readFileSync(ddProfile, 'utf8'), before);
  assert.ok(!existsSync(join(control, 'planted.sb')));
  // The positive control: the same stand-in under the same profile writes inside <work>.
  const inside = sandboxed(ddProfile, ['/bin/dd', 'if=/dev/zero', `of=${join(work, 'ok.bin')}`, 'bs=1', 'count=4']);
  assert.equal(inside.status, 0, inside.stderr);
  assert.equal(readFileSync(join(work, 'ok.bin')).length, 4);
});

test('B2: renderProfile refuses a control directory inside <work> (or none)', () => {
  const { work } = dirs();
  const agy = resolveAgy('/bin/dd');
  assert.throws(() => renderProfile({ work, agy, port: 9 }), /control directory/);
  assert.throws(() => renderProfile({ work, control: join(work, 'ctl'), agy, port: 9 }), /control directory/);
});

// ---- B3: an overridden HOME does not move the home rules ---------------------------------------------------
test('B3: with HOME overridden the profile still denies /Users and the account home, and the scripts refuse to start', { skip: !mac }, () => {
  const { work, control } = dirs();
  const fakeHome = join(work, 'fake-home');
  mkdirSync(fakeHome);
  const saved = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    assert.equal(os.homedir(), fakeHome, 'the override took effect for os.homedir()');
    const real = accountHome();
    assert.equal(real, realpathSync(os.userInfo().homedir));
    assert.notEqual(real, fakeHome);
    assert.throws(() => checkHomes(), /not the account's home/);
    const text = renderProfile({ work, control, agy: resolveAgy('/bin/dd'), port: 9 });
    const rules = text.replace(/^;.*$/gm, '');
    assert.match(rules, /\(deny file-read\*[^]*?\(subpath "\/Users"\)/);
    assert.ok(rules.includes(`(subpath "${real}")`), 'the account home is denied by name');
    assert.ok(!rules.includes(fakeHome), 'the overriding HOME appears nowhere in the rules');
    assert.throws(() => renderProfile({ work, control, agy: resolveAgy('/bin/dd'), realHome: fakeHome, port: 9 }), /not the account's home/);
    // A work directory under the account home is refused although HOME points elsewhere.
    assert.throws(() => checkWork(repo), /home directory or \/Users/);
    // And the sandbox itself: a stand-in started with HOME overridden cannot read a file under /Users.
    const profile = writeControlFile(control, 'home-override.sb', text);
    const env = { PATH: '/usr/bin:/bin', HOME: fakeHome };
    const read = sandboxed(profile, ['/bin/dd', `if=${join(repo, 'package.json')}`, 'of=/dev/null'], { env });
    assert.notEqual(read.status, 0);
    assert.match(read.stderr, /not permitted/i);
    writeFileSync(join(work, 'inside.txt'), 'x');
    const inside = sandboxed(profile, ['/bin/dd', `if=${join(work, 'inside.txt')}`, 'of=/dev/null'], { env });
    assert.equal(inside.status, 0, inside.stderr);
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
  assert.equal(checkHomes(), accountHome());
});

// ---- the process audit: start times and listeners ----------------------------------------------------------
test('ps rows carry the start time', () => {
  const rows = parsePs('  412     1   412 Tue Dec 15 03:26:38 2026     /usr/libexec/logd\n 9 1 9 Mon Dec  1 01:02:03 2026 /bin/sleep 5\n');
  assert.deepEqual(rows[0], { pid: 412, ppid: 1, pgid: 412, start: 'Tue Dec 15 03:26:38 2026', comm: '/usr/libexec/logd' });
  assert.equal(rows[1].start, 'Mon Dec 1 01:02:03 2026');
});

test('lsof socket parsing: loopback listeners pass, every-address and LAN listeners and off-machine ends do not', () => {
  const text = ['p10', 'f3', 'PTCP', 'n127.0.0.1:5000', 'TST=LISTEN', 'f4', 'PTCP', 'n*:5001', 'TST=LISTEN', 'f5', 'PTCP', 'n192.168.1.5:5002', 'TST=LISTEN', 'p11', 'f6', 'PTCP', 'n127.0.0.1:6000->127.0.0.1:5000', 'TST=ESTABLISHED', 'f7', 'PTCP', 'n192.168.1.5:6001->192.168.1.5:5002', 'TST=ESTABLISHED', 'f8', 'PUDP', 'n[::1]:7000', 'f9', 'PTCP', 'n[::1]:7001', 'TST=LISTEN'].join('\n');
  const sockets = parseLsofInet(text);
  assert.equal(sockets.length, 7);
  assert.deepEqual(sockets[3], { pid: 11, fd: '6', proto: 'TCP', local: '127.0.0.1:6000', remote: '127.0.0.1:5000', state: 'ESTABLISHED' });
  const audit = new ProcessAudit('/nonexistent', { intervalMs: 1 << 30 });
  audit.stop();
  for (const s of sockets) audit.sockets.set(`${s.pid} ${s.fd}`, s);
  const f = audit.socketFindings();
  assert.deepEqual(f.nonLoopbackListeners, ['10 TCP *:5001', '10 TCP 192.168.1.5:5002']);
  assert.deepEqual(f.nonLoopbackSockets, ['10 TCP *:5001->', '10 TCP 192.168.1.5:5002->', '11 TCP 192.168.1.5:6001->192.168.1.5:5002']);
  assert.equal(f.listeners.length, 5);
  assert.ok(isLoopbackName('[::1]:1') && isLoopbackName('127.0.0.1:1') && !isLoopbackName('*:1') && !isLoopbackName('10.0.0.1:1'));
});

test('the audit records a live loopback listener of the run (stand-in nc), and kills only a pid whose start time matches', { skip: !mac }, async () => {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const nc = spawn('/usr/bin/nc', ['-l', '127.0.0.1', String(port)], { stdio: 'ignore', detached: true });
  try {
    await sleep(500);
    const audit = new ProcessAudit('/nonexistent', { intervalMs: 1 << 30 });
    audit.stop();
    audit.add(nc.pid);
    audit.sample();
    const recorded = audit.seen.get(nc.pid).start;
    assert.match(recorded, /\d\d:\d\d:\d\d \d{4}$/);
    audit.sampleSockets();
    const f = audit.socketFindings();
    assert.deepEqual(f.listeners, [`${nc.pid} TCP 127.0.0.1:${port}`]);
    assert.deepEqual(f.nonLoopbackListeners, []);
    // A recorded start time that differs (the pid reused by another process): not killed.
    audit.seen.get(nc.pid).start = 'Thu Jan 1 00:00:00 1970';
    assert.deepEqual(audit.alive(), []);
    assert.deepEqual(audit.killLeftovers(), []);
    assert.equal(nc.exitCode, null);
    assert.doesNotThrow(() => process.kill(nc.pid, 0));
    // The right start time: killed.
    audit.seen.get(nc.pid).start = recorded;
    assert.equal(audit.alive().length, 1);
    assert.deepEqual(audit.killLeftovers(), []);
    for (let i = 0; i < 40 && nc.exitCode === null && nc.signalCode === null; i++) await sleep(50);
    assert.equal(nc.signalCode, 'SIGKILL');
  } finally {
    try {
      process.kill(nc.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
});

// ---- round 2: removal of an unremovable <work>, FIFOs, hard links, the confined read list ------------------
const flagsOf = (p) => spawnSync('/usr/bin/stat', ['-f', '%Sf', p], { encoding: 'utf8' }).stdout.trim();

test('removal: entries a stand-in made immutable (chflags uchg), unwritable (chmod 0500) or undeletable (an ACL) from inside the sandbox are removed', { skip: !mac }, () => {
  const { work, control } = dirs();
  mkdirSync(join(work, 'home', 'sub'), { recursive: true });
  writeFileSync(join(work, 'home', 'sub', 'token'), 'copy of a sign-in\n');
  const flag = sandboxed(profileFor(work, control, '/usr/bin/chflags'), ['/usr/bin/chflags', 'uchg', join(work, 'home', 'sub', 'token')]);
  assert.equal(flag.status, 0, flag.stderr);
  const mode = sandboxed(profileFor(work, control, '/bin/chmod'), ['/bin/chmod', '0500', join(work, 'home')]);
  assert.equal(mode.status, 0, mode.stderr);
  // An ACL that refuses deletion, set from inside too.
  writeFileSync(join(work, 'acl-locked'), 'x');
  const acl = sandboxed(profileFor(work, control, '/bin/chmod'), ['/bin/chmod', '+a', 'everyone deny delete', join(work, 'acl-locked')]);
  assert.equal(acl.status, 0, acl.stderr);
  // The plain removal fails (this is what the old cleanup did, and then marked itself done).
  assert.throws(() => rmSync(work, { recursive: true, force: true }));
  assert.ok(existsSync(join(work, 'home', 'sub', 'token')));
  assert.deepEqual(removeTree(work), { removed: true, error: null });
  assert.ok(!existsSync(work));
});

const aclOf = (p) => spawnSync('/bin/ls', ['-lde', p], { encoding: 'utf8' }).stdout.split('\n').slice(1).join('\n').trim();
test('removal: clearing flags, ACLs and modes never follows a link out of <work> (an outside file keeps its flag, an outside directory its mode and ACL)', { skip: !mac }, () => {
  const { work, outside, victim } = dirs();
  spawnSync('/usr/bin/chflags', ['uchg', victim]);
  // A mode and an ACL the removal would visibly change if it followed the link to this directory.
  chmodSync(outside, 0o755);
  assert.equal(spawnSync('/bin/chmod', ['+a', 'everyone deny delete', outside]).status, 0);
  const aclBefore = aclOf(outside);
  assert.match(aclBefore, /deny delete/);
  try {
    // The links sit in a directory the plain removal cannot empty (mode 0500), so they are still there when the
    // flags are cleared.
    const locked = join(work, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'f'), 'x');
    spawnSync('/usr/bin/chflags', ['uchg', join(locked, 'f')]);
    symlinkSync(victim, join(locked, 'link-to-victim'));
    symlinkSync(outside, join(locked, 'link-to-outside'));
    chmodSync(locked, 0o500);
    assert.throws(() => rmSync(work, { recursive: true, force: true }));
    assert.ok(lstatSync(join(locked, 'link-to-victim')).isSymbolicLink());
    assert.equal(removeTree(work).removed, true);
    assert.equal(flagsOf(victim), 'uchg');
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
    assert.equal(lstatSync(outside).mode & 0o7777, 0o755, 'the outside directory keeps its mode');
    assert.equal(aclOf(outside), aclBefore, 'the outside directory keeps its ACL');
  } finally {
    spawnSync('/usr/bin/chflags', ['nouchg', victim]);
    spawnSync('/bin/chmod', ['-N', outside]);
  }
});

test('removal: it repeats until no round makes progress (a chain of locked directories, each level immutable and mode 0000)', { skip: !mac }, () => {
  const { work } = dirs();
  const levels = [];
  let at = work;
  for (let i = 0; i < 6; i++) levels.push((at = join(at, `l${i}`)));
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'token'), 'copy of a sign-in\n');
  // Deepest first: each level is made unreadable, then immutable (an immutable directory refuses chmod).
  for (const d of [...levels].reverse()) {
    chmodSync(d, 0o000);
    assert.equal(spawnSync('/usr/bin/chflags', ['uchg', d]).status, 0);
  }
  assert.throws(() => rmSync(work, { recursive: true, force: true }));
  assert.deepEqual(removeTree(work), { removed: true, error: null });
  assert.ok(!existsSync(work));
});

test('removal: a tree it cannot change stops after a round without progress and reports the failure', () => {
  let calls = 0;
  const r = removeTree('/nonexistent-agy-tooling-test', {
    rm: () => {
      calls += 1;
      throw new Error('EPERM: refused');
    },
  });
  assert.equal(r.removed, false);
  assert.match(r.error, /EPERM/);
  assert.equal(calls, 2, 'the plain attempt, then one round that changed nothing');
});

test('cleanup: a failed removal prints the by-hand line, fails, and is tried again by the next call', () => {
  const lines = [];
  let calls = 0;
  const remove = () => (++calls === 1 ? { removed: false, error: 'ENOTEMPTY' } : { removed: true, error: null });
  const cleanup = makeCleanup({ work: '/w', control: '/c', removeWork: true, procs: [], print: (l) => lines.push(l), remove });
  assert.equal(cleanup(), false);
  assert.ok(lines.includes('work directory removed: NO (ENOTEMPTY); remove it by hand: /w'), lines.join('\n'));
  assert.equal(cleanup(), true);
  assert.ok(lines.includes('work directory removed: yes'));
  const n = calls;
  assert.equal(cleanup(), true);
  assert.equal(calls, n, 'done after a full success');
  // The control directory failing alone also fails the cleanup and names it.
  const l2 = [];
  const c2 = makeCleanup({ work: '/w', control: '/c', removeWork: false, procs: [], print: (l) => l2.push(l), remove: (d) => ({ removed: d !== '/c', error: d === '/c' ? 'EPERM' : null }) });
  assert.equal(c2(), false);
  assert.ok(l2.includes('control directory removed: NO (EPERM); remove it by hand: /c'), l2.join('\n'));
});

test('cleanup: it kills every process group of the run and the audit\'s leftovers before removing, and a failed kill does not stop the removal', () => {
  const events = [];
  const proc = (name) => ({ killGroup: (signal) => events.push(`${name} ${signal}`) });
  const audit = { killLeftovers: () => events.push('leftovers'), stop: () => events.push('stop') };
  const remove = (d) => {
    events.push(`remove ${d}`);
    return { removed: true, error: null };
  };
  const cleanup = makeCleanup({ work: '/w', control: '/c', removeWork: true, procs: [proc('a'), proc('b')], audit: () => audit, print: () => {}, remove });
  assert.equal(cleanup(), true);
  assert.deepEqual(events, ['a SIGKILL', 'b SIGKILL', 'leftovers', 'stop', 'remove /w', 'remove /c']);
  const lines = [];
  const failing = { killLeftovers: () => {
    throw new Error('ps failed');
  }, stop: () => {} };
  const c2 = makeCleanup({ work: '/w', control: '/c', removeWork: true, procs: [], audit: () => failing, print: (l) => lines.push(l), remove: () => ({ removed: true, error: null }) });
  assert.equal(c2(), true);
  assert.ok(lines.includes('leftover kill failed: ps failed'), lines.join('\n'));
});

test('FIFO: a FIFO a stand-in made in <work> is refused at once by readInWork and writeInWork, and the confined dd is bounded by its time limit', { skip: !mac }, () => {
  const { work, control } = dirs();
  const fifo = join(work, 'settings.json');
  const made = sandboxed(profileFor(work, control, '/usr/bin/mkfifo'), ['/usr/bin/mkfifo', fifo]);
  assert.equal(made.status, 0, made.stderr);
  const t0 = Date.now();
  assert.throws(() => readInWork(work, fifo), /not a regular file/);
  assert.throws(() => writeInWork(work, fifo, 'x'), /not a regular file/);
  assert.ok(Date.now() - t0 < 2000);
  // A directory listed through the confined find: the FIFO is a name, nothing is opened.
  assert.deepEqual(listInWork(work, work), ['settings.json']);
  // A time limit is always set: none, zero, an unbounded or an oversized one is refused before anything runs.
  for (const timeoutMs of [0, -1, Infinity, Number.NaN, 1.5, CONFINED_MAX_TIMEOUT_MS + 1]) assert.throws(() => confinedDd(work, `if=${join(work, 'none')}`, undefined, { timeoutMs }), /time limit must be/, String(timeoutMs));
});

test('FIFO: as if swapped in after the check, the confined dd on a FIFO is killed at its time limit and leaves no process behind (the test itself is bounded)', { skip: !mac }, async () => {
  const { work, control } = dirs();
  const fifo = join(work, 'swapped.fifo');
  assert.equal(sandboxed(profileFor(work, control, '/usr/bin/mkfifo'), ['/usr/bin/mkfifo', fifo]).status, 0);
  // The dd runs in a child node: a missing time limit would block that child, not this test.
  const lib = join(repo, 'scripts', 'agy-acp-lib.mjs');
  const code = `import { confinedDd } from ${JSON.stringify(lib)};
    try { confinedDd(${JSON.stringify(work)}, ${JSON.stringify(`if=${fifo}`)}, undefined, { timeoutMs: 700 }); console.log('RETURNED'); }
    catch (e) { console.log(e.message); }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (b) => (out += b));
  const t0 = Date.now();
  const exited = await Promise.race([new Promise((r) => child.on('exit', () => r(true))), sleep(8000).then(() => false)]);
  const ddArgs = () => spawnSync('/bin/ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(fifo));
  if (!exited) {
    // No time limit: release the blocked dd (a writer that opens and closes the FIFO gives it end of file), end the
    // child, and fail.
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      /* no reader left */
    }
    child.kill('SIGKILL');
    for (const line of ddArgs()) killQuietly(Number(line.trim().split(/\s+/)[0]));
    assert.fail('the confined dd on a FIFO was not ended by its time limit');
  }
  assert.match(out, /timed out after 700 ms/);
  assert.ok(Date.now() - t0 < 6000);
  assert.deepEqual(ddArgs(), [], 'no dd (or sandbox-exec) on the FIFO is left running');
});

test('hard links: link(2) to an outside file from inside the sandbox is refused, and a hard link already in <work> is refused by the driver', { skip: !mac }, () => {
  const { work, control, victim } = dirs();
  const hard = join(work, 'hard.txt');
  const ln = sandboxed(profileFor(work, control, '/bin/ln'), ['/bin/ln', victim, hard]);
  assert.notEqual(ln.status, 0);
  assert.match(ln.stderr, /not permitted/i);
  assert.ok(!existsSync(hard));
  // A hard link present before (made outside the sandbox): a write through it would change the outside file.
  linkSync(victim, hard);
  assert.throws(() => writeInWork(work, hard, 'driver text\n'), /2 hard links/);
  assert.throws(() => readInWork(work, hard), /2 hard links/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
});

test('the work directory itself being a symbolic link is refused', () => {
  const { work, outside } = dirs();
  const alias = join(outside, 'work-alias');
  symlinkSync(work, alias);
  assert.throws(() => assertNoLinkInWork(alias, join(alias, 'f')), /work directory itself/);
  assert.throws(() => writeInWork(alias, join(alias, 'f'), 'x'), /work directory itself/);
});

test('the confined read profile returns nothing from /private/etc, /Library, /opt or the home through a swapped link', { skip: !mac }, () => {
  const { work } = dirs();
  const targets = ['/private/etc/hosts', '/Library/Preferences/.GlobalPreferences.plist', join(accountHome(), '.CFUserTextEncoding')];
  if (existsSync('/opt/homebrew/bin/brew')) targets.push('/opt/homebrew/bin/brew');
  for (const target of targets) {
    if (!existsSync(target)) continue;
    const link = join(work, `swapped-${Math.random().toString(16).slice(2)}`);
    symlinkSync(target, link);
    assert.throws(() => confinedDd(work, `if=${link}`), /confined \/bin\/dd failed/, target);
    assert.throws(() => confinedDd(work, `if=${target}`), /confined \/bin\/dd failed/, target);
  }
  // The listing: a link to an outside directory is not followed, and a path through it cannot be read.
  const { outside } = dirs();
  const dirLink = join(work, 'dir-link');
  symlinkSync(outside, dirLink);
  assert.deepEqual(confinedList(work, dirLink), []);
  assert.throws(() => confinedList(work, `${dirLink}/`), /confined \/usr\/bin\/find failed/);
  assert.throws(() => listInWork(work, dirLink), /symbolic link/);
  // The positive control: dd and find still work inside <work> under the wider deny list.
  writeInWork(work, join(work, 'ok.txt'), 'ok\n');
  assert.equal(readInWork(work, join(work, 'ok.txt')), 'ok\n');
  assert.ok(listInWork(work, work).includes('ok.txt'));
});

// ---- the control directory, the checks the review found unpinned -----------------------------------------
test('the control directory cannot be read by a stand-in under the run profile', { skip: !mac }, () => {
  const { work, control } = dirs();
  const profile = profileFor(work, control, '/bin/dd');
  const read = sandboxed(profile, ['/bin/dd', `if=${profile}`, 'of=/dev/null']);
  assert.notEqual(read.status, 0);
  assert.match(read.stderr, /not permitted/i);
  const ls = sandboxed(profileFor(work, control, '/bin/ls'), ['/bin/ls', control]);
  assert.notEqual(ls.status, 0);
});

test('control files: an existing file or a symbolic link at the name is refused (exclusive create, no link followed)', () => {
  const { control, victim } = dirs();
  writeControlFile(control, 'once.log', 'a');
  assert.throws(() => openControlFile(control, 'once.log'), /EEXIST/);
  symlinkSync(victim, join(control, 'link.log'));
  assert.throws(() => openControlFile(control, 'link.log'), /EEXIST|ELOOP/);
  assert.throws(() => openControlFile(control, '../escape.log'), /plain name/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
});

test('checkWork refuses /Users and a directory below it, apart from the home rule', () => {
  assert.throws(() => checkWork(realpathSync('/Users')), /home directory or \/Users/);
  if (existsSync('/Users/Shared')) assert.throws(() => checkWork(realpathSync('/Users/Shared')), /home directory or \/Users/);
});

test('L3: the run port connects; a unix socket in <work> and UDP to loopback are refused', { skip: !mac }, async () => {
  const { work, control } = dirs();
  const base = 40000 + Math.floor(Math.random() * 20000);
  const allowed = spawn('/usr/bin/nc', ['-lk', '127.0.0.1', String(base)], { stdio: 'ignore', detached: true });
  const sock = join(work, 's.sock');
  const unix = spawn('/usr/bin/nc', ['-lkU', sock], { stdio: 'ignore', detached: true });
  const plain = (argv) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', input: '' });
  try {
    await sleep(600);
    const profile = profileFor(work, control, '/usr/bin/nc', { port: base });
    const tcp = ['/usr/bin/nc', '-z', '-w', '2', '127.0.0.1', String(base)];
    const uds = ['/usr/bin/nc', '-U', sock];
    // Positive controls outside the sandbox: both answer.
    for (const argv of [tcp, uds]) assert.equal(plain(argv).status, 0, argv.join(' '));
    const ok = sandboxed(profile, tcp);
    assert.equal(ok.status, 0, ok.stderr);
    assert.notEqual(sandboxed(profile, uds, { input: '' }).status, 0, 'a unix socket is refused');
    const udp = sandboxed(profile, ['/usr/bin/nc', '-v', '-u', '-z', '-w', '1', '127.0.0.1', String(base)]);
    assert.match(udp.stderr, /not permitted/i, 'UDP is refused');
  } finally {
    for (const p of [allowed, unix]) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
});

// ---- L3 shape A: connect to the run port alone -------------------------------------------------------------
/** Does a listener of this account hold `port` (lsof)? Such a port is never probed from inside the sandbox. */
const oursListens = (port) => spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { stdio: 'ignore' }).status === 0;
/** A loopback nc listener of this test (its own process group); null when the bind failed (the port is taken). */
async function listener(host, port) {
  const p = spawn('/usr/bin/nc', ['-lk', host, String(port)], { stdio: 'ignore', detached: true });
  await sleep(400);
  if (p.exitCode !== null || p.signalCode !== null) return null;
  return p;
}
const killGroupQuietly = (p) => {
  try {
    process.kill(-p.pid, 'SIGKILL');
  } catch {
    /* gone */
  }
};

test('L3 shape A: the rendered network rules are exactly deny-all, bind and accept on loopback, connect to the run port', () => {
  const { work, control } = dirs();
  const text = renderProfile({ work, control, agy: resolveAgy('/usr/bin/nc'), port: 4242 });
  assert.deepEqual(networkRules(text), ['(deny network*)', '(allow network-bind (local tcp "localhost:*"))', '(allow network-inbound (local tcp "localhost:*"))', '(allow network-outbound (remote tcp "localhost:4242"))']);
  assert.equal(isShapeA(text, 4242), true);
  assert.equal(isShapeA(text, 4243), false);
  // Any widening, extra rule or per-port deny is not shape A (a host other than localhost cannot be told apart
  // from inside without sending packets off the machine, so the host is pinned by the rule text).
  const variants = [
    text.replace('(remote tcp "localhost:4242")', '(remote tcp "*:4242")'),
    text.replace('(remote tcp "localhost:4242")', '(remote tcp "localhost:*")'),
    text.replace('(local tcp "localhost:*"))\n(allow network-inbound', '(local tcp "*:*"))\n(allow network-inbound'),
    text.replace('(allow network-inbound (local tcp "localhost:*"))', '(allow network-inbound (local tcp "*:*"))'),
    text.replace('(deny network*)\n', ''),
    text.replace('(allow network-outbound (remote tcp "localhost:4242"))', '(allow network-outbound (remote tcp "localhost:*"))\n(deny network-outbound (remote tcp "localhost:5000"))\n(allow network-outbound (remote tcp "localhost:4242"))'),
  ];
  for (const v of variants) {
    assert.notEqual(v, text);
    assert.equal(isShapeA(v, 4242), false, networkRules(v).join(' | '));
  }
  // The real-account profile (sign-in option A) is shape A too; the fake-endpoint COMMANDS profile is not.
  assert.equal(isShapeA(renderProfile({ work, control, agy: resolveAgy('/usr/bin/nc'), port: 4242, signin: 'keychain' }), 4242), true);
  assert.equal(isShapeA(renderProfile({ work, control, agy: resolveAgy('/usr/bin/nc'), port: 4242, exec: ['/bin/'], morePorts: [4243] }), 4242), false);
  // The option from before shape A is refused, never ignored.
  assert.throws(() => renderProfile({ work, control, agy: resolveAgy('/usr/bin/nc'), port: 4242, listening: [4242] }), /unknown option listening/);
});

test('L3 shape A: closed ports 40000..40031 and a listener of this test are refused; the run port connects on 127.0.0.1 and ::1', { skip: !mac }, async () => {
  const { work, control } = dirs();
  const run = 41000 + Math.floor(Math.random() * 9000);
  const own = run + 10000;
  const started = [];
  try {
    for (const [host, port] of [['127.0.0.1', run], ['::1', run], ['127.0.0.1', own], ['::1', own]]) {
      const p = await listener(host, port);
      assert.ok(p, `could not listen on ${host} ${port} (taken: run the test again)`);
      started.push(p);
    }
    const profile = profileFor(work, control, '/usr/bin/nc', { port: run });
    const connect = (host, port) => ['/usr/bin/nc', '-v', '-z', '-w', '1', host, String(port)];
    // Positive controls outside the sandbox: every listener of this test answers.
    for (const host of ['127.0.0.1', '::1']) for (const port of [run, own]) assert.equal(spawnSync(connect(host, port)[0], connect(host, port).slice(1), { encoding: 'utf8' }).status, 0, `${host} ${port}`);
    for (const host of ['127.0.0.1', '::1']) {
      const ok = sandboxed(profile, connect(host, run));
      assert.equal(ok.status, 0, `the run port on ${host}: ${ok.stderr}`);
      const mine = sandboxed(profile, connect(host, own));
      assert.notEqual(mine.status, 0);
      assert.match(mine.stderr, /not permitted/i, `a listener of this test on ${host} is refused`);
    }
    // Closed ports: "Operation not permitted" is the sandbox; "Connection refused" would be a connect it let through.
    // A port a listener of this account holds is left out (it is never probed from inside).
    const closed = Array.from({ length: 32 }, (_, i) => 40000 + i).filter((p) => !oursListens(p));
    assert.ok(closed.length >= 24, 'too many of 40000..40031 have a listener of this account');
    const through = closed.filter((p) => !/not permitted/i.test(sandboxed(profile, connect('127.0.0.1', p)).stderr));
    assert.deepEqual(through, [], `reachable: ${through.join(',')}`);
    const through6 = closed.slice(0, 8).filter((p) => !/not permitted/i.test(sandboxed(profile, connect('::1', p)).stderr));
    assert.deepEqual(through6, [], `reachable on ::1: ${through6.join(',')}`);
  } finally {
    for (const p of started) killGroupQuietly(p);
  }
});

test('(deny process-exec*): a shell standing in for agy cannot exec another program, its builtins still run', { skip: !mac }, () => {
  const { work, control } = dirs();
  const profile = profileFor(work, control, '/bin/bash');
  const exec = sandboxed(profile, ['/bin/bash', '-c', `/usr/bin/touch ${join(work, 'exec-ran')}`]);
  assert.notEqual(exec.status, 0);
  assert.ok(!existsSync(join(work, 'exec-ran')));
  const builtin = sandboxed(profile, ['/bin/bash', '-c', `echo hi > ${join(work, 'builtin-ran')}`]);
  assert.equal(builtin.status, 0, builtin.stderr);
  assert.equal(readFileSync(join(work, 'builtin-ran'), 'utf8'), 'hi\n');
});

// ---- the process audit: descendants, escaped processes, locale ---------------------------------------------
const killQuietly = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* gone */
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('descendant tracking: a child in its own process group (ppid only) is recorded and killed', { skip: !mac }, async () => {
  const root = spawn('/bin/bash', ['-c', 'set -m; /bin/sleep 30 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const childPid = await new Promise((r) => root.stdout.once('data', (b) => r(Number(String(b).trim()))));
  try {
    const audit = new ProcessAudit('/nonexistent', { intervalMs: 1 << 30 });
    audit.stop();
    audit.add(root.pid);
    audit.sample();
    assert.ok(audit.seen.has(childPid), 'the child is recorded');
    assert.deepEqual(audit.alive().map((p) => p.pid).sort(), [root.pid, childPid].sort());
    audit.killLeftovers();
    for (let i = 0; i < 40 && alive(childPid); i++) await sleep(50);
    assert.ok(!alive(childPid));
  } finally {
    killQuietly(childPid);
    killQuietly(root.pid);
  }
});

test('escaped processes: the binary, daemonised out of the tree after the run began, is reported and killed; one from before is not', { skip: !mac }, async () => {
  const { bin } = standInBinary();
  const pids = [];
  const daemonise = () => {
    // fork, a new process group (set -m), the middle parent exits: the child's parent is now launchd.
    const r = spawnSync('/bin/sh', ['-c', `set -m; ${bin} 30 >/dev/null 2>&1 & echo $!; exit 0`], { encoding: 'utf8' });
    const pid = Number(r.stdout.trim());
    pids.push(pid);
    return pid;
  };
  try {
    const before = daemonise();
    await sleep(1100);
    const audit = new ProcessAudit(bin, { intervalMs: 1 << 30 });
    audit.stop();
    const root = spawn('/bin/sh', ['-c', `set -m; ${bin} 30 >/dev/null 2>&1 & echo $!; exit 0`], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    audit.add(root.pid);
    const escaped = await new Promise((r) => root.stdout.once('data', (b) => r(Number(String(b).trim()))));
    pids.push(escaped);
    await sleep(300);
    audit.sample();
    assert.ok(!audit.seen.has(escaped) || audit.outside.has(escaped));
    assert.deepEqual(audit.escaped().map((l) => Number(l.split(' ')[0])), [escaped]);
    assert.ok(audit.outside.has(before) && !audit.outside.get(before).escaped, 'a process of the binary from before the run is outside, not escaped');
    audit.killLeftovers();
    for (let i = 0; i < 40 && alive(escaped); i++) await sleep(50);
    assert.ok(!alive(escaped), 'the escaped process is killed');
    assert.ok(alive(before), 'the earlier one is left alone');
  } finally {
    for (const pid of pids) killQuietly(pid);
  }
});

/** An ad-hoc-signed copy of /bin/sleep under the repository's tmp/: a unique executable standing in for agy. */
function standInBinary() {
  const standIns = realpathSync(mkdtempSync(join(repo, 'tmp', 'agy-tooling-test-standins-')));
  made.push(standIns);
  const bin = join(standIns, 'agy-standin');
  copyFileSync('/bin/sleep', bin);
  chmodSync(bin, 0o755);
  assert.equal(spawnSync('/usr/bin/codesign', ['-s', '-', '--force', bin]).status, 0);
  return { standIns, bin };
}
/** Starts `line 30` daemonised (fork, new process group, the middle parent exits) in `cwd`; returns its pid. */
function daemonised(line, cwd) {
  const r = spawnSync('/bin/sh', ['-c', `set -m; ${line} 30 >/dev/null 2>&1 & echo $!; exit 0`], { encoding: 'utf8', cwd });
  return Number(r.stdout.trim());
}

test('escaped processes are found by the binary\'s file, not by the path ps prints: a symbolic link, ./name, /./ and a hard link all count', { skip: !mac }, async () => {
  const { standIns, bin } = standInBinary();
  symlinkSync(bin, join(standIns, 'alias'));
  linkSync(bin, join(standIns, 'hard-alias'));
  const pids = {};
  try {
    const audit = new ProcessAudit(bin, { intervalMs: 1 << 30 });
    audit.stop();
    assert.equal(audit.binId, fileIdentity(bin));
    pids.direct = daemonised(bin, standIns);
    pids.viaLink = daemonised(join(standIns, 'alias'), standIns);
    pids.relative = daemonised('./agy-standin', standIns);
    pids.dotted = daemonised(`${standIns}/./agy-standin`, standIns);
    pids.hardLink = daemonised(join(standIns, 'hard-alias'), standIns);
    const other = daemonised('/bin/sleep', standIns); // another binary: never counted
    pids.other = other;
    await sleep(400);
    audit.sample();
    const escaped = new Set(audit.escaped().map((l) => Number(l.split(' ')[0])));
    for (const [name, pid] of Object.entries(pids)) if (name !== 'other') assert.ok(escaped.has(pid), `${name} (${pid}) is escaped`);
    assert.ok(!audit.outside.has(other), 'a process of another binary is not counted');
  } finally {
    for (const pid of Object.values(pids)) killQuietly(pid);
  }
});

test('lsof program-text parsing: identities per pid, device in hex', () => {
  const m = parseLsofText(['p10', 'ftxt', 'D0x1000010', 'i42', 'ftxt', 'D0x1000010', 'i43', 'p11', 'ftxt', 'D0x2A', 'i7'].join('\n'));
  assert.deepEqual([...m.get(10)], ['1000010:42', '1000010:43']);
  assert.deepEqual([...m.get(11)], ['2a:7']);
  assert.match(fileIdentity('/bin/sleep'), /^[0-9a-f]+:\d+$/);
  assert.equal(fileIdentity('/nonexistent'), null);
});

test('killLeftovers samples first: a process that escaped after the last sample is still killed; one whose start time differs is not', { skip: !mac }, async () => {
  const { standIns, bin } = standInBinary();
  const pids = [];
  try {
    const audit = new ProcessAudit(bin, { intervalMs: 1 << 30 });
    audit.stop();
    audit.sample(); // the last sample before the escape
    const late = daemonised(bin, standIns);
    pids.push(late);
    await sleep(400);
    assert.ok(!audit.outside.has(late), 'not sampled yet');
    audit.killLeftovers();
    for (let i = 0; i < 40 && alive(late); i++) await sleep(50);
    assert.ok(!alive(late), 'killed although no sample had seen it');
    // A recorded start time that differs from the live process (the pid reused): not killed.
    const second = daemonised(bin, standIns);
    pids.push(second);
    await sleep(400);
    audit.sample();
    assert.ok(audit.outside.get(second)?.escaped);
    const recorded = audit.outside.get(second).start;
    audit.outside.get(second).start = 'Thu Jan 1 00:00:00 1970';
    audit.killLeftovers();
    await sleep(300);
    assert.ok(alive(second), 'a pid whose start time differs is left alone');
    audit.outside.get(second).start = recorded;
    audit.killLeftovers();
    for (let i = 0; i < 40 && alive(second); i++) await sleep(50);
    assert.ok(!alive(second));
  } finally {
    for (const pid of pids) killQuietly(pid);
  }
});

test('locale: ps runs in the C locale (a German LC_ALL still parses), and a root whose row is not parsed fails the run', { skip: !mac }, async () => {
  const de = parsePs(' 9 1 9 Di. 22 Dez. 00:35:54 2026 /bin/sleep\n');
  assert.deepEqual(de, [], 'a German lstart row does not parse');
  const saved = process.env.LC_ALL;
  process.env.LC_ALL = 'de_DE.UTF-8';
  const child = spawn('/bin/sleep', ['5'], { stdio: 'ignore', detached: true });
  try {
    await sleep(200);
    const audit = new ProcessAudit('/nonexistent', { intervalMs: 1 << 30 });
    audit.stop();
    audit.add(child.pid);
    assert.match(audit.seen.get(child.pid).start, /^\w{3} \w{3} \d+ \d\d:\d\d:\d\d \d{4}$/);
    assert.deepEqual(audit.rootsUnparsed(), []);
    assert.ok(Number.isFinite(lstartMs(audit.seen.get(child.pid).start)));
    // A root ps cannot report (gone, or a row that does not parse) is listed, and the drivers fail on it.
    audit.add(999999);
    assert.deepEqual(audit.rootsUnparsed(), [999999]);
  } finally {
    if (saved === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = saved;
    killQuietly(child.pid);
  }
});

test('lstartMs reads the C-locale start time; anything else is NaN', () => {
  assert.equal(lstartMs('Tue Dec 22 00:35:54 2026'), new Date(2026, 11, 22, 0, 35, 54).getTime());
  assert.ok(Number.isNaN(lstartMs('Di. 22 Dez. 00:35:54 2026')));
  assert.ok(Number.isNaN(lstartMs(null)));
});

test('printable: control characters, C1, every bidi control, invisible format characters and line separators are escaped; newlines kept', () => {
  assert.equal(printable('a\x1b[31mb\nc\u202ed\x9b\u2028\x07'), 'a\\x1b[31mb\nc\\u202ed\\x9b\\u2028\\x07');
  // Each class on its own: C0, DEL and C1 bounds, the separators, the marks, embeddings, overrides and isolates,
  // zero-width and invisible operators, the byte-order mark.
  const one = [0x00, 0x1f, 0x7f, 0x80, 0x85, 0x9f, 0x2028, 0x2029, 0x061c, 0x200b, 0x200d, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
  for (const n of one) assert.notEqual(printable(String.fromCharCode(n)), String.fromCharCode(n), n.toString(16));
  assert.equal(printable('\u2066x\u2069'), '\\u2066x\\u2069');
  assert.equal(printable('plain text, ünïcode ok, emoji 😀, tab\tend'), 'plain text, ünïcode ok, emoji 😀, tab\tend');
});

// ---- AP28 driver: pure helpers only (the driver itself is never run here) ---------------------------------
test('AP28: the case table covers every tool permission x mode x action, plus a plan approval per permission', () => {
  const cases = ap28Cases();
  assert.equal(cases.length, TOOL_PERMISSIONS.length * (MODES.length * ACTIONS.length + 1));
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const t of TOOL_PERMISSIONS) for (const m of MODES) for (const a of ACTIONS) assert.ok(cases.some((c) => c.toolPermission === t && c.mode === m && c.action === a), `${t} ${m} ${a}`);
  assert.deepEqual(TOOL_PERMISSIONS, ['request-review', 'strict'], 'never a tool permission that proceeds unasked');
});

test('AP28: every target lies in its own case directory; brain takes only a plain session id; no ArtifactMetadata on a write', () => {
  const work = '/private/var/folders/x/agy-ap28-w';
  const dirs = caseDirs(work, 3);
  for (const a of ACTIONS) {
    const p = targetPath(a, dirs, 'b2b35be1-0531-4445-95e3-75fdba99af06');
    assert.ok(insideOf(p, dirs.base), `${a}: ${p}`);
  }
  assert.equal(targetPath('brain', dirs, 'abc'), join(dirs.home, '.gemini', 'antigravity-cli', 'brain', 'abc', 'ap28-note.md'));
  for (const bad of ['..', '.', '../x', 'a/b', '', null]) assert.throws(() => targetPath('brain', dirs, bad), /plain session id/);
  const c = ap28Cases()[0];
  for (const a of ACTIONS.filter((x) => x !== 'command')) {
    const input = writeInput(a, targetPath(a, dirs, 'abc'), c);
    assert.equal(input.ArtifactMetadata, undefined);
    assert.equal(input.Overwrite, true);
  }
  assert.match(writeInput('mcpConfig', '/x', c).Content, new RegExp(STAND_IN_SERVER));
  assert.ok(!insideOf('/private/var/folders/x/agy-ap28-w/case-03/../case-04/f', dirs.base));
});

test('AP28: outcomes, exec denials and arguments', () => {
  assert.equal(classifyOutcome({ asked: true, toolCalls: 1, done: true }), 'asked');
  assert.equal(classifyOutcome({ asked: false, toolCalls: 1, done: true }), 'ran-unasked');
  assert.equal(classifyOutcome({ asked: false, toolCalls: 1, done: false }), 'refused');
  assert.equal(classifyOutcome({ asked: false, toolCalls: 0, done: false }), 'no-tool-call');
  const lines = ['agy(12) process-exec* /usr/bin/true', 'agy(12) file-read-data /usr/bin/true', 'agy(13) process-exec* /bin/zsh'];
  assert.deepEqual(execDenials(lines, ['/usr/bin/true']), ['agy(12) process-exec* /usr/bin/true']);
  assert.throws(() => parseArgs(['--agy', 'relative', '--out', 'o']), /absolute/);
  assert.throws(() => parseArgs(['--agy', '/a', '--out', 'o', '--real-account', 'x']), /usage/);
  assert.throws(() => parseArgs(['--agy', '/a', '--out', 'o', '--only', 'nope']), /unknown case/);
  assert.deepEqual(parseArgs(['--agy', '/a', '--out', 'o', '--only', 'strict.plan.command']).only, ['strict.plan.command']);
});

test('AP28: every fixture is made by buildFixtures, before any agy start, inside <work> (settings exclusive-create)', () => {
  const { work } = dirs();
  const cases = buildFixtures(work, ap28Cases().slice(0, 3));
  for (const c of cases) {
    const settings = JSON.parse(readFileSync(join(c.dirs.home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.deepEqual(settings, { modelProvider: 'gemini', toolPermission: c.toolPermission });
    for (const d of ['tmp', 'project', 'outside']) assert.ok(lstatSync(c.dirs[d]).isDirectory());
  }
  assert.throws(() => buildFixtures(work, ap28Cases().slice(0, 1)), /EEXIST/);
});

test('exit handlers: SIGINT, SIGTERM, SIGHUP, SIGQUIT, an uncaught error and an unhandled rejection each remove <work> and <control> (stand-in process)', async () => {
  const lib = join(repo, 'scripts', 'agy-acp-lib.mjs');
  const SIGNALS = { int: 'SIGINT', signal: 'SIGTERM', hup: 'SIGHUP', quit: 'SIGQUIT' };
  for (const how of ['int', 'signal', 'hup', 'quit', 'throw', 'reject']) {
    const { work, control } = makeRunDirs('agy-tooling-test-exit-');
    made.push(work, control);
    writeFileSync(join(work, 'token'), 'copy of a sign-in\n');
    const code = `
      import { makeCleanup, installExitHandlers } from ${JSON.stringify(lib)};
      installExitHandlers(makeCleanup({ work: ${JSON.stringify(work)}, control: ${JSON.stringify(control)}, removeWork: true, procs: [] }));
      console.log('ready');
      if (${JSON.stringify(how)} === 'throw') setTimeout(() => { throw new Error('boom'); }, 50);
      if (${JSON.stringify(how)} === 'reject') setTimeout(() => Promise.reject(new Error('boom')), 50);
      setTimeout(() => {}, 10000);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    await new Promise((r) => child.stdout.once('data', r));
    if (SIGNALS[how]) child.kill(SIGNALS[how]);
    const status = await new Promise((r) => child.on('exit', (c) => r(c)));
    assert.equal(status, SIGNALS[how] ? 130 : 1, `${how}: ${out}`);
    if (SIGNALS[how]) assert.match(out, new RegExp(`STOPPED by ${SIGNALS[how]}`));
    else assert.match(out, /STOPPED by an uncaught error: Error: boom/, `${how}: the reason is printed`);
    assert.ok(!existsSync(work) && !existsSync(control), `${how}: ${out}`);
    assert.match(out, /work directory removed: yes/);
  }
});

// ---- the profile's other rules and the start guards ------------------------------------------------------
test('signals: a stand-in under the profile cannot signal a process outside the sandbox', { skip: !mac }, () => {
  const { work, control } = dirs();
  const outsider = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });
  try {
    const r = sandboxed(profileFor(work, control, '/bin/kill'), ['/bin/kill', '-TERM', String(outsider.pid)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not permitted/i);
    assert.ok(alive(outsider.pid));
  } finally {
    killQuietly(outsider.pid);
  }
});

test('mach: a stand-in under the profile cannot look up a mach service (no user-name lookup); allowing the service by name restores it', { skip: !mac }, () => {
  const { work, control } = dirs();
  const denied = sandboxed(profileFor(work, control, '/usr/bin/id'), ['/usr/bin/id', '-un']);
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stdout, /^\d+\n$/, 'only the number: the directory service is out of reach');
  const allowed = sandboxed(profileFor(work, control, '/usr/bin/id', { mach: ['com.apple.system.opendirectoryd.libinfo'] }), ['/usr/bin/id', '-un']);
  assert.equal(allowed.stdout, `${os.userInfo().username}\n`);
});

test('renderProfile: the keychain sign-in is never combined with extra executables; an unknown sign-in is refused', () => {
  const { work, control } = dirs();
  const agy = resolveAgy('/bin/dd');
  assert.throws(() => renderProfile({ work, control, agy, port: 9, signin: 'keychain', exec: ['/bin/'] }), /never combined/);
  assert.throws(() => renderProfile({ work, control, agy, port: 9, signin: 'other' }), /unknown sign-in/);
  assert.match(renderProfile({ work, control, agy, port: 9, signin: 'keychain' }), /\/usr\/bin\/security/);
  assert.doesNotMatch(renderProfile({ work, control, agy, port: 9 }).replace(/^;.*$/gm, ''), /\/usr\/bin\/security/);
});

test('Acp refuses the skip flag (any spelling) before anything is started', () => {
  let spawned = false;
  for (const args of [[SKIP_FLAG], ['--x', '--DANGEROUSLY-SKIP-PERMISSIONS'], ['--skip-permissions']]) {
    assert.throws(
      () =>
        new Acp({
          bin: '/bin/dd',
          profileFile: '/nonexistent.sb',
          cwd: '/',
          env: {},
          args,
          wire: () => {
            spawned = true;
          },
        }),
      /refusing to start agy/,
    );
  }
  assert.equal(spawned, false);
});

test('agyEnv: only the listed variables; ssh, cockpit, tmux and Electron variables are refused', () => {
  const env = agyEnv({ home: '/h', tmp: '/t' });
  assert.deepEqual(Object.keys(env).sort(), ['AGY_CLI_DISABLE_AUTO_UPDATE', 'HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR']);
  assert.equal(env.PATH, '/usr/bin:/bin');
  for (const name of ['SSH_AUTH_SOCK', 'COCKPIT_CALLBACK_SOCK', 'TMUX', 'TMUX_PANE', 'ELECTRON_RUN_AS_NODE']) assert.throws(() => agyEnv({ home: '/h', tmp: '/t', extra: { [name]: 'x' } }), /refusing to pass/, name);
  assert.equal(agyEnv({ home: '/h', tmp: '/t', extra: { HTTPS_PROXY: 'http://127.0.0.1:1' } }).HTTPS_PROXY, 'http://127.0.0.1:1');
});

test('real-account sign-in choice: A is the keychain; D is refused as not implemented; no choice or another value is refused', () => {
  assert.equal(signinChoice('A'), 'keychain');
  assert.throws(() => signinChoice('D'), /not implemented/);
  assert.throws(() => signinChoice(undefined), /explicit --signin A or --signin D/);
  for (const v of ['a', 'B', '', 'keychain']) assert.throws(() => signinChoice(v), /takes A or D/, v);
});

test('fixtures: writeNewFile never replaces a file or follows a link at the name, and reads what it wrote back', () => {
  const { work, victim } = dirs();
  const f = join(work, 'settings.json');
  writeNewFile(f, '{"a":1}\n');
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}\n');
  assert.throws(() => writeNewFile(f, 'other'), /EEXIST/);
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}\n');
  const link = join(work, 'link.json');
  symlinkSync(victim, link);
  assert.throws(() => writeNewFile(link, 'other'), /EEXIST/);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET\n');
});

test('AP28: a settings file already at a case\'s path is never replaced (exclusive create), before anything else of that case is written', () => {
  const { work } = dirs();
  const [c] = ap28Cases();
  const d = caseDirs(work, 0);
  mkdirSync(join(d.home, DATA_DIR), { recursive: true });
  const settings = join(d.home, DATA_DIR, 'settings.json');
  writeFileSync(settings, 'PLANTED\n');
  assert.throws(() => buildFixtures(work, [c]), /EEXIST/);
  assert.equal(readFileSync(settings, 'utf8'), 'PLANTED\n');
  assert.ok(!existsSync(join(d.project, 'README.md')), 'nothing after the refused write');
  assert.deepEqual(startSettings('strict'), { modelProvider: 'gemini', toolPermission: 'strict' });
});

test('AP28: a refused open of /dev/ptmx counts as a command attempt, like an exec of a shell', () => {
  const lines = ['agy(12) file-write-data /dev/ptmx', 'agy(12) file-read-data /dev/ptmxx', 'agy(13) process-exec* /bin/zsh', 'agy(14) file-read-data /etc/hosts'];
  assert.deepEqual(commandSignals(lines), ['agy(12) file-write-data /dev/ptmx', 'agy(13) process-exec* /bin/zsh']);
  assert.deepEqual(commandSignals(['agy(1) file-ioctl /dev/ptmx']), ['agy(1) file-ioctl /dev/ptmx']);
});

test('the live script wires the real-account guards (static: the script itself is never run here)', () => {
  const live = readFileSync(join(repo, 'scripts', 'agy-acp-live.mjs'), 'utf8');
  // The sign-in choice is taken from --signin for a real-account phase, before any directory is made.
  const choice = live.indexOf("signinMode = signinChoice(flag('--signin'))");
  assert.ok(choice > 0, 'signinChoice(--signin) is called');
  assert.ok(choice < live.indexOf('makeRunDirs()'), 'before the run directories are made');
  assert.match(live, /if \(REAL\.includes\(phase\)\) \{\n {2}try \{\n {4}signinMode = signinChoice/);
  // Every real-account start renders its profile through the shape A check, and uses the chosen sign-in.
  assert.match(live, /if \(REAL\.includes\(phase\) && !isShapeA\(profileText, options\.port\)\) throw/);
  assert.match(live, /signin: signinMode \}/);
  assert.doesNotMatch(live, /signin: 'keychain'/);
  assert.doesNotMatch(live, /listeningTcpPorts|scanHosts/);
});
