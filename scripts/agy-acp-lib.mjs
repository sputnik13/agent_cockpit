// Shared parts of the opt-in agy test tooling (scripts/agy-acp-probe.mjs, scripts/agy-acp-live.mjs):
// the sandbox profile, one `agy acp` process under it, a fake model endpoint, the sandbox denial log and
// the process audit. docs/proposals/_active_agy-harness.md, "Live testing under an operating-system sandbox".
// macOS only. Nothing here runs in an automated suite (scripts/test-agy-sandbox-tooling.mjs checks the
// confinement parts with stand-in binaries, never agy).
//
// Two directories per run. `<work>` is the only place the profile lets agy write. `<control>` is a sibling the
// profile does not let agy write (or read): the rendered profiles and agy's stderr live there. After the first
// agy start the driver neither writes, reads nor lists `<work>` with its own (unsandboxed) file calls, because
// agy could have planted a symbolic link, a hard link or a FIFO there: every later write, read and listing goes
// through `/bin/dd` or `/usr/bin/find` confined by a profile that allows writes in `<work>` alone and denies
// reads of /Users, the home and the rest of the profile's L4 list (writeInWork, readInWork, listInWork), after a
// check that no component of the path (`<work>` itself included) is a symbolic link, that a file is a regular
// file with one link, and under a time limit. What the driver still does with its own calls in `<work>`:
// `lstat` (the checks themselves, `present`), and, once every process of the run is killed, the end-of-run
// listing of the throwaway home (`lstat`/`readdir`) and the removal (removeTree).
//
// Everything printed from agy, the model or the wire goes through `printable` (control characters escaped).
// Evidence files keep the raw text: they are untrusted data.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const SKIP_FLAG = '--dangerously-skip-permissions';
const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), 'agy-sandbox.sb.tmpl');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Is this code unit printed escaped? C0 (but newline and tab), DEL, C1, the line and paragraph separators, every
 * bidirectional control (the Arabic letter mark, the left-to-right and right-to-left marks, the embeddings and
 * overrides, the isolates), and the invisible format characters around them (zero-width space, joiners, word
 * joiner and invisible operators, the byte-order mark). Other format characters (tags, variation selectors) are
 * printed as they are.
 */
const unprintable = (n) =>
  (n < 0x20 && n !== 0x0a && n !== 0x09) ||
  (n >= 0x7f && n <= 0x9f) ||
  n === 0x061c ||
  (n >= 0x200b && n <= 0x200f) ||
  n === 0x2028 ||
  n === 0x2029 ||
  (n >= 0x202a && n <= 0x202e) ||
  (n >= 0x2060 && n <= 0x2064) ||
  (n >= 0x2066 && n <= 0x2069) ||
  n === 0xfeff;
/** A string safe to print on a terminal: every unprintable code unit escaped as \xNN or \uNNNN. */
export const printable = (value) =>
  Array.from(String(value), (c) => {
    const n = c.charCodeAt(0);
    if (c.length > 1 || !unprintable(n)) return c;
    return n > 0xff ? `\\u${n.toString(16).padStart(4, '0')}` : `\\x${n.toString(16).padStart(2, '0')}`;
  }).join('');
/** console.log through printable. */
export const say = (line = '') => console.log(printable(line));

export function requireMacSandbox() {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
    throw new Error('this tooling needs macOS sandbox-exec: without it nothing confines agy');
  }
}

/** The agy binary: an absolute path, resolved, a regular file. Never a name looked up on PATH or by a shell. */
export function resolveAgy(path) {
  if (!path || !isAbsolute(path)) throw new Error('--agy must be the absolute path of the agy binary (an alias or a PATH lookup is refused)');
  const bin = realpathSync(path);
  if (!lstatSync(bin).isFile()) throw new Error(`${bin} is not a regular file`);
  return bin;
}

export const under = (dir, parent) => dir === parent || dir.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * The account's home directory from the user database (getpwuid), resolved. Never `$HOME`: an overridden HOME
 * would move every rule that protects the home to a directory of the caller's choosing.
 */
export function accountHome() {
  return realpathSync(os.userInfo().homedir);
}

/** `$HOME`, when set, must name the account's home. Anything else refuses the run. Returns the account's home. */
export function checkHomes(env = process.env) {
  const account = accountHome();
  if (env.HOME === undefined || env.HOME === '') return account;
  let given = env.HOME;
  try {
    given = realpathSync(env.HOME);
  } catch {
    /* a HOME that does not exist differs */
  }
  if (given !== account) throw new Error(`HOME (${env.HOME}) is not the account's home directory (${account}): refusing to start. Unset HOME or set it to the account's home`);
  return account;
}

/** Files that would make agy, walking up from the project, load instructions, hooks or settings. */
const WALK_UP_NAMES = ['.git', '.agents', '.gemini', '.antigravity', '.env', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'ANTIGRAVITY.md'];

/** A work directory must be outside /Users and the account's home, and outside any repository or instruction-carrying tree. */
export function checkWork(dir) {
  const work = realpathSync(dir);
  const home = accountHome();
  if (under(work, home) || under(work, '/Users')) throw new Error(`the work directory ${work} is under the home directory or /Users`);
  for (let at = dirname(work); ; at = dirname(at)) {
    for (const name of WALK_UP_NAMES) {
      if (existsSync(join(at, name))) throw new Error(`the work directory has ${join(at, name)} above it`);
    }
    if (dirname(at) === at) break;
  }
  return work;
}

/**
 * A fresh `<work>` and a fresh `<control>` under the system temp directory, siblings, neither inside the other
 * (resolved: the profile needs symlink-free paths). `<control>` is mode 0700.
 */
export function makeRunDirs(prefix = 'agy-p0-') {
  const base = realpathSync(os.tmpdir());
  const work = checkWork(mkdtempSync(join(base, prefix)));
  const control = realpathSync(mkdtempSync(join(base, `${prefix}control-`)));
  chmodSync(control, 0o700);
  if (under(control, work) || under(work, control)) throw new Error('the control directory and the work directory overlap');
  return { work, control };
}

/** A new file in `<control>`, opened once (exclusive create, no symbolic link followed). Returns the descriptor. */
export function openControlFile(control, name) {
  const file = join(control, name);
  if (dirname(file) !== control) throw new Error(`not a plain name: ${name}`);
  return openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}
/** Writes a new file in `<control>` (exclusive create, no symbolic link followed). */
export function writeControlFile(control, name, text) {
  const fd = openControlFile(control, name);
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return join(control, name);
}

/**
 * `path` lies lexically inside `<work>`, and no existing component of it below `<work>` is a symbolic link.
 * Throws otherwise. (A check, then a use: the confined dd below is what holds if agy swaps a component between.)
 */
export function assertNoLinkInWork(work, path) {
  if (!isAbsolute(path) || resolve(path) !== path || !under(path, work)) throw new Error(`not a normalised path inside the work directory: ${path}`);
  const top = lstatSync(work, { throwIfNoEntry: false });
  if (!top || top.isSymbolicLink() || !top.isDirectory()) throw new Error(`the work directory itself is not a plain directory: ${work}`);
  let at = work;
  for (const part of relative(work, path).split(sep).filter(Boolean)) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error(`refusing a path through a symbolic link: ${at}`);
  }
}

/** Does `path` exist (a symbolic link counts, and is not followed)? */
export const present = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The names in a directory of `<work>`: no-link check, then a confined `find -P` (NUL-separated, no link
 * followed). [] when it does not exist or is not a directory.
 */
export function listInWork(work, dir, { timeoutMs = CONFINED_TIMEOUT_MS } = {}) {
  assertNoLinkInWork(work, dir);
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return [];
  return confinedList(work, dir, { timeoutMs });
}
/**
 * The second layer under listInWork, with no path check of its own: one `find -P` under confinedIoProfile(work)
 * (a symbolic link given as `dir` is not followed; a directory outside `<work>` cannot be read). Exported for the
 * stand-in test.
 */
export function confinedList(work, dir, { timeoutMs = CONFINED_TIMEOUT_MS } = {}) {
  const out = confinedRun(work, [FIND, '-P', dir, '-mindepth', '1', '-maxdepth', '1', '-print0'], undefined, timeoutMs);
  return out
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((p) => p.slice(dir.length + 1))
    .sort();
}

/**
 * The read denials of the agy profile's L4 list (scripts/agy-sandbox.sb.tmpl), plus all of /Users, the account
 * home, /private/etc and all of /Library and /opt: what the driver's own confined dd and find may not read.
 */
export const CONFINED_READ_DENY = ['/Users', '/Volumes', '/private/var/folders', '/private/tmp', '/private/var/tmp', '/opt', '/usr/local', '/Applications', '/Library', '/private/etc', '/private/var/log', '/private/var/root', '/private/var/db'];
const DD = '/bin/dd';
const FIND = '/usr/bin/find';
const CONFINED_TIMEOUT_MS = 20000;
/** The profile of the driver's own dd and find: write only in `<work>`, no read outside it of the list above, no exec but the two, no network. */
export function confinedIoProfile(work) {
  const home = accountHome();
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${quoted(work)}) (literal "/dev/null"))`,
    `(deny file-read* ${[...CONFINED_READ_DENY, home].map((p) => `(subpath ${quoted(p)})`).join(' ')})`,
    `(allow file-read* (subpath ${quoted(work)}))`,
    '(deny process-exec*)',
    `(allow process-exec (literal ${quoted(DD)}) (literal ${quoted(FIND)}))`,
    '(deny network*)',
  ].join('\n');
}
/** The longest time limit a confined call may be given: a limit is always set, finite and positive. */
export const CONFINED_MAX_TIMEOUT_MS = 120000;
function confinedRun(work, argv, input, timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CONFINED_MAX_TIMEOUT_MS) throw new Error(`confined ${argv[0]}: the time limit must be 1 to ${CONFINED_MAX_TIMEOUT_MS} ms, not ${timeoutMs}`);
  const r = spawnSync(SANDBOX_EXEC, ['-p', confinedIoProfile(work), ...argv], {
    input,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    maxBuffer: 256 << 20,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGKILL') throw new Error(`confined ${argv[0]} timed out after ${timeoutMs} ms`);
  if (r.status !== 0) throw new Error(`confined ${argv[0]} failed: ${printable(String(r.stderr).split('\n')[0])}`);
  return r.stdout;
}
/** Throws unless `path` is absent (when `mayBeAbsent`) or a regular file with exactly one link. */
function assertPlainFile(path, { mayBeAbsent }) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) {
    if (mayBeAbsent) return;
    throw new Error(`no such file: ${path}`);
  }
  if (!st.isFile()) throw new Error(`not a regular file (a FIFO, device, socket or directory): ${path}`);
  if (st.nlink !== 1) throw new Error(`refusing a file with ${st.nlink} hard links: ${path}`);
}
/**
 * The second layer under writeInWork/readInWork, with no path check of its own: one dd under
 * confinedIoProfile(work). Exported for the stand-in test, which shows it holds when the first layer is passed
 * (as after a component swapped between the check and the use).
 */
export function confinedDd(work, operand, input, { timeoutMs = CONFINED_TIMEOUT_MS } = {}) {
  return confinedRun(work, [DD, operand, 'bs=65536'], input, timeoutMs);
}
/**
 * Writes (creates or truncates) a file in `<work>` after agy may have run: no-link check, an existing target
 * must be a regular file with one link (a hard link would write the other name's file), then a confined dd
 * under a time limit.
 */
export function writeInWork(work, path, data, opts = {}) {
  assertNoLinkInWork(work, path);
  assertPlainFile(path, { mayBeAbsent: true });
  confinedDd(work, `of=${path}`, typeof data === 'string' ? Buffer.from(data) : data, opts);
}
/** Reads a file of `<work>` back: no-link check (the file itself included), a regular file with one link, then a confined dd under a time limit. */
export function readInWork(work, path, encoding = 'utf8', opts = {}) {
  assertNoLinkInWork(work, path);
  assertPlainFile(path, { mayBeAbsent: false });
  const out = confinedDd(work, `if=${path}`, undefined, opts);
  return encoding ? out.toString(encoding) : out;
}

/**
 * Removes a directory tree this run made. When a plain removal fails (agy may have set the user-immutable
 * flag, an ACL or a mode such as 0000 or 0500 inside `<work>`), it clears the flags without following a link
 * (`chflags -R -P nouchg,nouappnd`), makes every directory it can reach 0700 and clears the ACL of every entry it
 * can reach (its own lstat walk, links skipped, `chmod -h -N` by name: `chmod -R -P -N` was found to strip the ACL
 * of a link's TARGET outside the tree) and tries again; it repeats while a round changes what it can see (each round
 * reaches one level deeper under directories agy locked), and stops when a round changes nothing. Returns
 * { removed, error }.
 */
export function removeTree(dir, { rm = rmSync, maxRounds = 256 } = {}) {
  const attempt = () => {
    try {
      rm(dir, { recursive: true, force: true });
    } catch (e) {
      return e;
    }
    return lstatSync(dir, { throwIfNoEntry: false }) ? new Error('still present after removal') : null;
  };
  let error = attempt();
  if (!error) return { removed: true, error: null };
  // What a round can see: every entry reachable without following a link, with its mode. A round that leaves
  // this unchanged made no progress.
  const state = () => {
    const seen = [];
    const visit = (d) => {
      const st = lstatSync(d, { throwIfNoEntry: false });
      if (!st) return;
      seen.push(`${st.mode} ${d}`);
      if (!st.isDirectory()) return;
      let names = [];
      try {
        names = readdirSync(d);
      } catch {
        /* unreadable */
      }
      for (const name of names) visit(join(d, name));
    };
    visit(dir);
    return seen.join('\n');
  };
  // Immutable and append-only flags first (an immutable directory refuses a mode change), then every directory
  // made searchable and writable (a directory agy left mode 0000 hides its own flagged entries), then the ACLs of
  // every entry reached, never of a link (or through one). The processes of the run are all killed by now, so no
  // entry is swapped between the walk and the use.
  const walk = (d, reached) => {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    reached.push(d);
    if (!st.isDirectory()) return;
    try {
      chmodSync(d, 0o700);
    } catch {
      /* not ours to change */
    }
    let names = [];
    try {
      names = readdirSync(d);
    } catch {
      /* unreadable */
    }
    for (const name of names) walk(join(d, name), reached);
  };
  for (let round = 0, before = state(); round < maxRounds; round++) {
    spawnSync('/usr/bin/chflags', ['-R', '-P', 'nouchg,nouappnd', dir], { stdio: 'ignore' });
    const reached = [];
    walk(dir, reached);
    for (let i = 0; i < reached.length; i += 256) spawnSync('/bin/chmod', ['-h', '-N', ...reached.slice(i, i + 256)], { stdio: 'ignore' });
    error = attempt();
    if (!error) return { removed: true, error: null };
    const after = state();
    if (after === before) break;
    before = after;
  }
  return { removed: false, error: printable(error.message) };
}

/**
 * The end of a run, whatever ends it: kills the run's process groups and leftovers, removes `<control>`, and
 * `<work>` when `removeWork` (a real-account run: it holds a copy of the sign-in). On a failed removal it prints
 * the directory to remove by hand and returns false; it counts as done only once every removal succeeded, so a
 * later call (the `exit` handler) tries again.
 */
export function makeCleanup({ work, control, removeWork, procs, audit = () => null, print = say, remove = removeTree }) {
  let done = false;
  return function cleanup() {
    if (done) return true;
    for (const a of procs) a.killGroup('SIGKILL');
    try {
      audit()?.killLeftovers();
      audit()?.stop();
    } catch (e) {
      print(`leftover kill failed: ${e.message}`);
    }
    let ok = true;
    if (removeWork) {
      const r = remove(work);
      print(r.removed ? 'work directory removed: yes' : `work directory removed: NO (${r.error}); remove it by hand: ${work}`);
      ok &&= r.removed;
    } else print(`work directory kept for inspection: ${work}`);
    const c = remove(control);
    if (!c.removed) print(`control directory removed: NO (${c.error}); remove it by hand: ${control}`);
    ok &&= c.removed;
    done = ok;
    return ok;
  };
}
/**
 * Runs `cleanup` on SIGINT, SIGTERM, SIGHUP, SIGQUIT (exit 130), an uncaught error or rejection (exit 1) and on
 * exit. SIGKILL, a crash of node itself and a hang run nothing.
 */
export function installExitHandlers(cleanup, print = say) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
    process.on(signal, () => {
      print(`STOPPED by ${signal}`);
      cleanup();
      process.exit(130);
    });
  }
  const fatal = (e) => {
    print(`STOPPED by an uncaught error: ${e?.stack ?? e}`);
    cleanup();
    process.exit(1);
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  process.on('exit', () => cleanup());
}

const quoted = (path) => {
  if (!isAbsolute(path) || /["\\\n]/.test(path)) throw new Error(`not usable in a sandbox profile: ${path}`);
  return `"${path}"`;
};

/**
 * The profile text. `exec`: extra executables (fake-endpoint probes only). `mach`: global mach service names
 * agy may look up. `signin: 'keychain'`: sign-in option A, for a real-model run the owner has agreed to: agy
 * may run /usr/bin/security (how it reads the keychain) and that program may read the keychain files. Writes
 * stay denied (L1), so the keychain file cannot be changed from inside.
 */
export const SECURITY_TOOL = '/usr/bin/security';
export function renderProfile({ work, control, agy, realHome = accountHome(), port, exec = [], mach = [], pty = false, morePorts = [], signin = null, ...unknown }) {
  // An option this renderer does not know (`listening`, from before L3 shape A) is refused, never ignored.
  if (Object.keys(unknown).length) throw new Error(`renderProfile: unknown option ${Object.keys(unknown).join(', ')}`);
  // The profile is written to <control>, which no write rule of the profile may cover.
  if (!control || under(control, work) || under(work, control)) throw new Error('renderProfile: a control directory outside the work directory is required');
  if (realHome !== accountHome()) throw new Error(`renderProfile: the home to deny (${realHome}) is not the account's home`);
  if (signin !== null && signin !== 'keychain') throw new Error(`renderProfile: unknown sign-in option ${signin}`);
  if (signin && exec.length) throw new Error('renderProfile: the keychain sign-in is never combined with extra executables');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('renderProfile: one loopback port is required');
  if ((pty || morePorts.length) && exec.length === 0) throw new Error('renderProfile: pty and morePorts are for fake-endpoint probes (with exec) only');
  for (const name of mach) if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`bad mach service name: ${name}`);
  for (const p of morePorts) if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`renderProfile: bad port ${p}`);
  const ancestors = new Set();
  for (const leaf of [agy, work]) for (let at = dirname(leaf); at !== dirname(at); at = dirname(at)) ancestors.add(at);
  const blocks = {
    '@ANCESTORS@': [...ancestors].map((p) => `(literal ${quoted(p)})`).join(' '),
    '@EXEC_EXTRA@': exec.length
      ? `; FAKE-ENDPOINT PROBE ONLY: the commands a scripted model asks for${pty ? ', and their terminal' : ''}.\n(allow process-exec ${exec.map((p) => `(${p.endsWith('/') ? 'subpath' : 'literal'} ${quoted(p.replace(/\/$/, ''))})`).join(' ')})${
          pty ? '\n(allow file-write* (literal "/dev/ptmx") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))' : ''
        }${morePorts.length ? `\n(allow network-outbound ${morePorts.map((p) => `(remote tcp "localhost:${p}")`).join(' ')})` : ''}`
      : '; (no extra executable)',
    '@SIGNIN@': signin
      ? [
          '; SIGN-IN OPTION A (real-model run): agy may run the keychain tool, and that tool alone (not agy, so',
          '; not agy\'s read tool either) may read the keychain files. Nobody may write them (L1).',
          `(allow process-exec (literal ${quoted(SECURITY_TOOL)}))`,
          `(allow file-read* (require-all (process-path ${quoted(SECURITY_TOOL)}) (require-any (subpath ${quoted(`${realHome}/Library/Keychains`)}) (literal ${quoted(`${realHome}/Library/Preferences/com.apple.security.plist`)}))))`,
          `(allow file-read-metadata (literal ${quoted(realHome)}) (literal ${quoted(`${realHome}/Library`)}) (literal ${quoted(`${realHome}/Library/Preferences`)}))`,
        ].join('\n')
      : '; (no keychain sign-in: the keychain is unreadable and /usr/bin/security cannot run)',
    '@MACH_ALLOW@': [
      mach.length ? `(allow mach-lookup ${mach.map((n) => `(global-name "${n}")`).join(' ')})` : '; (no mach service for agy)',
      // The security daemon decrypts a keychain item for the keychain tool; agy itself gets no access to it.
      ...(signin ? [`(allow mach-lookup (require-all (process-path ${quoted(SECURITY_TOOL)}) (global-name "com.apple.SecurityServer")))`] : []),
    ].join('\n'),
  };
  const simple = { '@WORK@': quoted(work).slice(1, -1), '@AGY@': quoted(agy).slice(1, -1), '@REAL_HOME@': quoted(realHome).slice(1, -1), '@PORT@': String(port) };
  // Comment lines keep their placeholders: they are the template's own documentation.
  const text = readFileSync(TEMPLATE, 'utf8')
    .split('\n')
    .map((line) => (line.startsWith(';') ? line : line.replace(/@[A-Z_]+@/g, (key) => blocks[key] ?? simple[key] ?? key)))
    .join('\n');
  if (/@[A-Z_]+@/.test(text.replace(/^;.*$/gm, ''))) throw new Error('renderProfile: a placeholder was left in the profile');
  return text;
}

/** The rule lines of a rendered profile that name the network, comments dropped, whitespace collapsed. */
export const networkRules = (text) =>
  text
    .split('\n')
    .filter((line) => !line.startsWith(';') && /\bnetwork/.test(line))
    .map((line) => line.trim().replace(/\s+/g, ' '));
/**
 * Is this rendered profile's network part exactly L3 shape A for `port`: everything denied, bind and accept on
 * loopback, connect to `port` alone? Any other network rule (a wildcard or a second outbound allow, a host other
 * than `localhost`, a per-port deny) is not shape A. A real-account start refuses any profile that is not.
 */
export function isShapeA(text, port) {
  const want = ['(deny network*)', '(allow network-bind (local tcp "localhost:*"))', '(allow network-inbound (local tcp "localhost:*"))', `(allow network-outbound (remote tcp "localhost:${port}"))`];
  return JSON.stringify(networkRules(text)) === JSON.stringify(want);
}

/**
 * The sign-in a real-account phase uses, from `--signin`: `A` is the keychain pass-through (renderProfile's
 * `signin: 'keychain'`). `D` (a sign-in that lives only inside the sandbox) is not implemented and is refused, as
 * is no choice at all: a real-account run needs the owner's explicit choice (the proposal's U5).
 */
export function signinChoice(value) {
  if (value === 'A') return 'keychain';
  if (value === 'D') throw new Error('--signin D (a sign-in that lives only inside the sandbox) is not implemented: refusing the run');
  if (value === undefined) throw new Error("a real-account phase needs an explicit --signin A or --signin D (the owner's choice, U5)");
  throw new Error(`--signin takes A or D, not ${value}`);
}

/**
 * Writes a NEW file (exclusive create: an existing file or a symbolic link at the name refuses), then reads it
 * back and compares. For fixtures, before the first agy start only.
 */
export function writeNewFile(path, text) {
  writeFileSync(path, text, { flag: 'wx' });
  const back = readFileSync(path, 'utf8');
  if (back !== text) throw new Error(`a fixture read back differently: ${path}`);
}

/** The environment of a sandboxed agy: only what is listed. Nothing is inherited. */
export function agyEnv({ home, tmp, extra = {} }) {
  for (const name of Object.keys(extra)) {
    if (/^(SSH_|COCKPIT_|TMUX|ELECTRON_)/.test(name)) throw new Error(`refusing to pass ${name} to agy`);
  }
  return { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: tmp, TERM: 'dumb', LANG: 'en_US.UTF-8', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...extra };
}

const clip = (line, max = 4000) => (line.length > max ? `${line.slice(0, max)}... (${line.length})` : line);

/** One `agy acp` process under the sandbox, speaking ACP on stdio. */
export class Acp {
  /**
   * @param {{bin: string, profileFile: string, cwd: string, env: Record<string,string>, args?: string[],
   *          wire: (line: string) => void, stderrFd?: number}} o
   *   stderrFd: a descriptor of a file in <control> (openControlFile), handed to agy as its stderr and closed
   *   here once the child has it. agy's stderr is then never a path inside <work> the driver writes.
   */
  constructor(o) {
    const args = o.args ?? [];
    // No caller can pass the skip flag: this tooling never starts agy with its approvals switched off.
    if (args.some((a) => a === SKIP_FLAG || /skip-permissions/i.test(a))) throw new Error(`refusing to start agy with ${SKIP_FLAG}`);
    if (!isAbsolute(o.bin)) throw new Error('agy must be started by its absolute path');
    this.argv = [o.bin, 'acp', '--disable-telemetry', ...args];
    this.wire = o.wire;
    // No shell: sandbox-exec execs agy directly and is replaced by it. Its own process group, so that the
    // whole tree, and only it, can be ended. Only stdio is passed on by intent (node opens its own descriptors
    // close-on-exec); a descriptor node itself inherited without close-on-exec is not checked here.
    try {
      this.child = spawn(SANDBOX_EXEC, ['-f', o.profileFile, ...this.argv], { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', o.stderrFd ?? 'ignore'], detached: true });
    } finally {
      if (o.stderrFd !== undefined) closeSync(o.stderrFd);
    }
    this.pid = this.child.pid;
    this.nextId = 1;
    this.waiting = new Map();
    this.updates = [];
    this.raw = [];
    this.asked = [];
    this.onAsk = null;
    this.exited = null;
    this.bytesIn = 0;
    this.child.on('exit', (code, signal) => {
      this.exited = { code, signal, at: Date.now() };
      for (const done of this.waiting.values()) done({ exited: true });
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      this.bytesIn += line.length + 1;
      this.wire(`<< ${clip(line)}`);
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      this.raw.push({ at: Date.now(), m });
      if (m.method !== undefined && m.id !== undefined && m.id !== null) {
        this.asked.push(m);
        this.onAsk?.(m);
      } else if (m.method !== undefined) {
        this.updates.push({ at: Date.now(), ...(m.params?.update ?? { sessionUpdate: m.method }) });
      } else if (this.waiting.has(m.id)) {
        const done = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        done(m);
      }
    });
  }
  write(message) {
    const line = JSON.stringify(message);
    this.wire(`>> ${clip(line)}`);
    this.child.stdin.write(`${line}\n`);
  }
  request(method, params, { timeout = 30000, bare = false } = {}) {
    const id = this.nextId++;
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        done({ timeout: true });
      }, timeout);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        done(m);
      });
      this.write(bare ? { id, method, params } : { jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params });
  }
  respond(id, result) {
    this.write({ jsonrpc: '2.0', id, result });
  }
  respondError(id, code, message) {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }
  kinds(from = 0) {
    return [...new Set(this.updates.slice(from).map((u) => u.sessionUpdate))];
  }
  init(clientCapabilities = {}) {
    return this.request('initialize', { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'cockpit-probe', version: '0' } });
  }
  prompt(sessionId, text, timeout = 60000) {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, { timeout });
  }
  /** End of input, then a wait; SIGKILL of the process group (ours alone) if it is still there. */
  async close(waitMs = 6000) {
    if (!this.exited) {
      this.child.stdin.end();
      for (let waited = 0; !this.exited && waited < waitMs; waited += 100) await sleep(100);
    }
    const clean = this.exited;
    this.killGroup('SIGKILL');
    return clean;
  }
  killGroup(signal) {
    try {
      process.kill(-this.pid, signal);
    } catch {
      /* the group is gone */
    }
  }
}

export const answerPermission = (acp, kind) => (m) => {
  if (m.method !== 'session/request_permission') return;
  const option = m.params.options.find((o) => o.kind === kind);
  acp.respond(m.id, { outcome: { outcome: 'selected', optionId: option.optionId } });
};

/** A fake Gemini Developer API on loopback. `plan(turnIndex)` returns the parts of the next model answer. */
export async function startFakeModel(wire, name = 'FAKE') {
  const state = { plan: () => [{ text: 'fake reply' }], toolTurns: 0, modelCalls: [], requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        /* not JSON */
      }
      wire(`${name} ${req.method} ${req.url.split('?')[0]}`);
      // The key is recorded only for the probes' own fake keys (which fake did agy call, and with which key).
      const key = String(req.headers['x-goog-api-key'] ?? '');
      state.requests.push({ method: req.method, path: req.url.split('?')[0], headers: Object.keys(req.headers), fakeKey: key.startsWith('fake-') ? key : key ? '(a key that is not a probe key)' : '' });
      if (!/enerateContent/.test(req.url)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'fake: not found', status: 'NOT_FOUND' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (parts, last) =>
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts }, index: 0, ...(last ? { finishReason: 'STOP' } : {}) }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110, thoughtsTokenCount: 3 },
        })}\n\n`;
      // agy names a conversation with a second, tool-less call: answer it without using the plan.
      if (!body?.tools) {
        res.end(frame([{ text: 'Fake title' }], true));
        return;
      }
      state.modelCalls.push(body);
      const parts = state.plan(state.toolTurns++);
      for (let i = 0; i < parts.length; i++) {
        const { delayMs, ...part } = parts[i];
        if (delayMs) await sleep(delayMs);
        if (res.destroyed) return;
        res.write(frame([part], i === parts.length - 1));
      }
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    state,
    usePlan(p) {
      state.plan = p;
      state.toolTurns = 0;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

export const toolCall = (name, args, after = 'After the tool.') => (i) =>
  i % 2 === 0 ? [{ functionCall: { name, args } }] : [{ text: after }];
export const command = (line) => toolCall('run_command', { CommandLine: line, WaitMsBeforeAsync: 60000, toolSummary: 'probe' });
export const slow = () => [{ text: 'part one. ' }, { text: 'part two. ', delayMs: 2500 }, { text: 'part three.', delayMs: 2500 }];

/** `ps` rows: pid, parent, group, start time (`lstart`, to the second) and command. */
export function parsePs(text) {
  return text
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[4].replace(/\s+/g, ' '), comm: m[5] }));
}
/** `lstart` as printed by ps under LC_ALL=C (local time, to the second) -> milliseconds, or NaN. */
export function lstartMs(start) {
  const m = /^\w{3} (\w{3}) (\d+) (\d\d):(\d\d):(\d\d) (\d{4})$/.exec(start ?? '');
  const month = m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]) : -1;
  return month < 0 ? NaN : new Date(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}
/** ps always runs in the C locale: `lstart` is locale-formatted, and only the C form parses. */
const ps = (pids = null) =>
  parsePs(
    execFileSync('/bin/ps', pids ? ['-o', 'pid=,ppid=,pgid=,lstart=,comm=', '-p', pids.join(',')] : ['-axo', 'pid=,ppid=,pgid=,lstart=,comm='], {
      encoding: 'utf8',
      maxBuffer: 16 << 20,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    }),
  );

/** Is the host part of an lsof `host:port` name a loopback address? `*` (every address) is not. */
export function isLoopbackName(name) {
  const host = name.startsWith('[') ? name.slice(1, name.indexOf(']')) : name.slice(0, name.lastIndexOf(':'));
  return /^127\./.test(host) || host === '::1' || host === 'localhost';
}
/** The inet sockets in `lsof -F pPnT` output: pid, protocol, local and remote name, TCP state. */
export function parseLsofInet(text) {
  const out = [];
  let pid = null;
  let cur = null;
  for (const line of text.split('\n')) {
    const [tag, value] = [line[0], line.slice(1)];
    if (tag === 'p') pid = Number(value);
    else if (tag === 'f') out.push((cur = { pid, fd: value, proto: '', local: '', remote: null, state: null }));
    else if (cur && tag === 'P') cur.proto = value;
    else if (cur && tag === 'n') [cur.local, cur.remote = null] = value.split('->');
    else if (cur && tag === 'T' && value.startsWith('ST=')) cur.state = value.slice(3);
  }
  return out;
}
/** A listener: a TCP socket in LISTEN, or any UDP socket with no remote end. */
export const isListener = (s) => (s.proto === 'TCP' && s.state === 'LISTEN') || (s.proto === 'UDP' && s.remote === null);

/** A file's identity, `<device hex>:<inode>` (as lsof prints them), or null when it cannot be read. */
export function fileIdentity(path) {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.dev.toString(16)}:${st.ino}`;
  } catch {
    return null;
  }
}
/** pid -> the identities of every file it maps as program text (`lsof -d txt -F pDi`: `D0x<hex>`, `i<inode>`). */
export function parseLsofText(text) {
  const out = new Map();
  let pid = null;
  let dev = null;
  for (const line of text.split('\n')) {
    const [tag, value] = [line[0], line.slice(1)];
    if (tag === 'p') {
      pid = Number(value);
      if (!out.has(pid)) out.set(pid, new Set());
      dev = null;
    } else if (tag === 'f') dev = null;
    else if (tag === 'D') dev = value.replace(/^0x/i, '').toLowerCase();
    else if (tag === 'i' && pid !== null && dev !== null) out.get(pid).add(`${dev}:${value}`);
  }
  return out;
}
/** The program-text identities of these pids, one lsof per 256 pids. Pids lsof cannot see are absent. */
function textIdentities(pids) {
  const out = new Map();
  for (let i = 0; i < pids.length; i += 256) {
    let text = '';
    try {
      text = execFileSync('/usr/sbin/lsof', ['-a', '-d', 'txt', '-F', 'pDi', '-p', pids.slice(i, i + 256).join(',')], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      text = String(e.stdout ?? ''); // lsof exits 1 when one of the pids is gone
    }
    for (const [pid, ids] of parseLsofText(text)) out.set(pid, ids);
  }
  return out;
}

/**
 * The process audit (L9). `roots` are the pids this run spawned (each its own process group). It samples the
 * process table and remembers every process of those groups or descended from them, with its start time (a pid
 * the system reused later is not this run's), and every process running the agy binary that is NOT one of them
 * (an agy outside the sandbox). "Running the agy binary" is decided by the file, not by the path ps prints: a
 * process whose program text (lsof `txt`) is the binary's device and inode counts, whatever name it was started
 * by (a symbolic link, `./agy`, `/a/./agy`); each process is looked up once (pid and start time). Every fifth
 * sample, and on `sampleSockets()`, it lists the inet sockets of the run's live processes (lsof), so that the end
 * of run can check that every listener is bound to loopback and every socket has loopback ends.
 */
export class ProcessAudit {
  constructor(bin, { intervalMs = 400 } = {}) {
    this.bin = bin;
    /** The binary's file identity (null: none, nothing matches by identity). */
    this.binId = fileIdentity(bin);
    /** The run's start, to the second (ps start times have no finer resolution). */
    this.since = Math.floor(Date.now() / 1000) * 1000;
    this.roots = new Set();
    /** Roots whose ps row could not be read or parsed: the run fails (rootsUnparsed). */
    this.unparsed = new Set();
    /** pid -> { comm, start } */
    this.seen = new Map();
    /** pid -> { ppid, start, escaped }: processes of the run's binary that are not in the tree. */
    this.outside = new Map();
    /** "pid start" of every process whose program text was already looked up. */
    this.looked = new Set();
    /** "pid proto local->remote" -> socket */
    this.sockets = new Map();
    this.ticks = 0;
    this.timer = setInterval(() => {
      this.sample();
      if (++this.ticks % 5 === 0) this.sampleSockets();
    }, intervalMs);
    this.timer.unref();
  }
  add(pid) {
    this.roots.add(pid);
    let start = null;
    try {
      start = ps([pid])[0]?.start ?? null;
    } catch {
      /* gone already */
    }
    this.seen.set(pid, { comm: 'agy (root)', start });
    if (start === null) this.unparsed.add(pid);
  }
  /** Roots whose start time was never read: with them the pid checks cannot hold, so the run fails. */
  rootsUnparsed() {
    return [...this.unparsed].filter((pid) => this.seen.get(pid)?.start === null);
  }
  /** Is this row the process recorded under its pid (same start time)? */
  ours(p) {
    const s = this.seen.get(p.pid);
    return s !== undefined && (s.start === null || s.start === p.start);
  }
  sample() {
    let table;
    try {
      table = ps();
    } catch {
      return undefined;
    }
    for (const p of table) {
      const s = this.seen.get(p.pid);
      if (s && s.start === null && this.roots.has(p.pid)) s.start = p.start;
    }
    const mine = new Set(table.filter((p) => this.ours(p)).map((p) => p.pid));
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of table) {
        if (!mine.has(p.pid) && !this.seen.has(p.pid) && (mine.has(p.ppid) || this.roots.has(p.pgid))) {
          mine.add(p.pid);
          this.seen.set(p.pid, { comm: p.comm, start: p.start });
          grew = true;
        }
      }
    }
    // A process running the run's binary that is not in the tree. Started after the run began, it is taken to
    // have escaped it (fork, setsid, fork again, the middle parent gone): it is reported and killed.
    const fresh = table.filter((p) => !mine.has(p.pid) && !this.outside.has(p.pid) && !this.looked.has(`${p.pid} ${p.start}`));
    const ids = this.binId ? textIdentities(fresh.map((p) => p.pid)) : new Map();
    for (const p of fresh) {
      const byFile = ids.get(p.pid)?.has(this.binId) === true;
      // A pid lsof could not see (another account's, or one that has not exec'd yet) is looked up again only
      // while it is younger than three seconds.
      if (!this.binId || ids.has(p.pid) || !(Date.now() - lstartMs(p.start) < 3000)) this.looked.add(`${p.pid} ${p.start}`);
      if (byFile || p.comm === this.bin) this.outside.set(p.pid, { ppid: p.ppid, start: p.start, escaped: lstartMs(p.start) >= this.since });
    }
    this.lastAlive = table.filter((p) => this.ours(p));
    return table;
  }
  /** Processes of this run still alive (pid and start time both match). */
  alive() {
    this.sample();
    return this.lastAlive ?? [];
  }
  /** Records the inet sockets of this run's live processes. */
  sampleSockets() {
    const pids = (this.lastAlive ?? []).map((p) => p.pid);
    if (pids.length === 0) return;
    let out = '';
    try {
      out = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', pids.join(','), '-i', '-F', 'pPnT'], { encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      out = String(e.stdout ?? ''); // lsof exits 1 when it finds nothing
    }
    for (const s of parseLsofInet(out)) this.sockets.set(`${s.pid} ${s.proto} ${s.local}->${s.remote ?? ''}`, { ...s, comm: this.seen.get(s.pid)?.comm });
  }
  /** Listeners not bound to a loopback address, and sockets with an end that is not loopback. */
  socketFindings() {
    const all = [...this.sockets.values()];
    return {
      listeners: all.filter(isListener).map((s) => `${s.pid} ${s.proto} ${s.local}`),
      nonLoopbackListeners: all.filter((s) => isListener(s) && !isLoopbackName(s.local)).map((s) => `${s.pid} ${s.proto} ${s.local}`),
      nonLoopbackSockets: all.filter((s) => !isLoopbackName(s.local) || (s.remote !== null && !isLoopbackName(s.remote))).map((s) => `${s.pid} ${s.proto} ${s.local}->${s.remote ?? ''}`),
    };
  }
  /** Processes of the run's binary outside the tree, started after the run began: "pid start". */
  escaped() {
    return [...this.outside.entries()].filter(([, o]) => o.escaped).map(([pid, o]) => `${pid} ${o.start}`);
  }
  /**
   * Ends what is left of this run. It samples first (so a process that escaped since the last sample is
   * recorded), then, from that one table: every escaped process (see `escaped()`) and every process recorded as
   * descended from this run's own agy processes, each by pid and only while the pid has the start time recorded
   * for it. A command agy started lives in its own session, so the process-group kill does not reach it. Returns
   * the pids it skipped (pid reused, or a root never sampled; a root is ended by its process-group kill).
   */
  killLeftovers() {
    const skipped = [];
    const table = this.sample() ?? [];
    for (const [pid, o] of this.outside) {
      if (!o.escaped || !table.some((p) => p.pid === pid && p.start === o.start)) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    for (const p of table.filter((row) => this.ours(row))) {
      if (this.seen.get(p.pid)?.start !== p.start) {
        skipped.push(p.pid);
        continue;
      }
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    return skipped;
  }
  stop() {
    clearInterval(this.timer);
  }
}

/** Sandbox denials logged for the given pids since `since` (a Date). One string per denial, pid kept. */
export function sandboxDenials(since, pids, names = ['agy']) {
  const pad = (n) => String(n).padStart(2, '0');
  const start = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`;
  let out = '';
  try {
    out = execFileSync('/usr/bin/log', ['show', '--start', start, '--style', 'compact', '--predicate', 'sender == "Sandbox" AND eventMessage CONTAINS "deny("'], {
      encoding: 'utf8',
      maxBuffer: 256 << 20,
    });
  } catch (e) {
    return { error: String(e.message).slice(0, 200), lines: [] };
  }
  const wanted = new Set([...pids].map(String));
  const lines = [];
  for (const line of out.split('\n')) {
    const m = line.match(/Sandbox: (.+?)\((\d+)\) deny\(\d+\) (.*)$/);
    // By pid, and by name: a forked child that is refused its exec lives too briefly to be sampled.
    if (m && (wanted.has(m[2]) || names.includes(m[1]))) lines.push(`${m[1]}(${m[2]}) ${m[3]}`);
  }
  return { lines };
}

/** Denials grouped as "operation target" with counts, pids dropped: what agy tried, in short. */
export function summarizeDenials(lines) {
  const counts = new Map();
  for (const line of lines) {
    const key = line.replace(/^\S+\(\d+\) /, '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([what, n]) => `${String(n).padStart(4)}  ${what}`);
}

export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
