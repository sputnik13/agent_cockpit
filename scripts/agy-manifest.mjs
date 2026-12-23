#!/usr/bin/env node
// Before and after manifests for the sandboxed agy runs (layer L9 of
// docs/proposals/_active_agy-harness.md, "Live testing under an operating-system sandbox").
// Read-only: it stats and hashes, it never writes outside the --out file.
//
//   node scripts/agy-manifest.mjs snapshot --agy <abs path> --repo <worktree> [--repo <worktree>] --out before.json
//   node scripts/agy-manifest.mjs diff before.json after.json
//
// Two classes of path:
//   strict  the real agy directories, the launch agents, the shell start-up files, ~/.ssh, ~/.config, the agy
//           binary, the crontab and each named worktree (git status, HEAD, untracked list). Any change fails.
//   busy    ~/Library/Preferences, ~/Library/Application Support and ~/Library/Caches. Other running apps
//           write there all day, so a change is a failure only when its path looks like agy's
//           (AGY_LIKE); every other change is counted per top-level entry and printed, not asserted.
// The login keychain file's date is reported, never asserted (sign-in option A).
// Files are hashed up to HASH_LIMIT; the agy binary (about 300 MB) is always hashed in full, streamed.
// The home is the account's (the user database), never $HOME: with HOME overridden the manifest would watch
// the wrong tree.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountHome } from './agy-acp-lib.mjs';

const HASH_LIMIT = 8 << 20;
const AGY_LIKE = /antigravity|(^|[^a-z])agy([^a-z]|$)|gemini|jetski|jetbox/i;
// Never descended: the real cockpit profiles (never touched), and Apple stores whose listing can raise a
// privacy prompt. Their own top-level entry is still recorded.
const NO_DESCENT = /^(agent-cockpit|Agent Cockpit|AddressBook|CallHistoryDB|CallHistoryTransactions|CloudDocs|FileProvider|Knowledge|MobileSync|com\.apple\..*|CrashReporter)$/;

const home = accountHome();
const sha = (data) => createHash('sha256').update(data).digest('hex');
/** sha256 of a whole file, read in 1 MiB pieces. */
export function shaFile(path) {
  const h = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest('hex');
}

function entry(path, hash, { always = false } = {}) {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    return { err: e.code };
  }
  if (st.isSymbolicLink()) {
    let to = '?';
    try {
      to = readlinkSync(path);
    } catch {
      /* unreadable link */
    }
    return { t: 'l', to, m: st.mtimeMs };
  }
  if (st.isDirectory()) return { t: 'd', m: st.mtimeMs };
  const out = { t: 'f', s: st.size, m: st.mtimeMs };
  if (hash && st.isFile() && (always || st.size <= HASH_LIMIT)) {
    try {
      out.h = always ? shaFile(path) : sha(readFileSync(path));
    } catch (e) {
      out.h = `unreadable:${e.code}`;
    }
  }
  return out;
}

function walk(root, { hash, skipTop = null }, files = {}) {
  const top = entry(root, false);
  files[root] = top;
  if (top.t !== 'd') {
    if (top.t === 'f') files[root] = entry(root, hash);
    return files;
  }
  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let names;
    try {
      names = readdirSync(dir);
    } catch (e) {
      files[dir] = { ...files[dir], err: e.code };
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      const e = entry(path, hash);
      files[path] = e;
      if (e.t !== 'd') continue;
      if (depth === 0 && skipTop?.test(name)) {
        files[path] = { ...e, notDescended: true };
        continue;
      }
      stack.push([path, depth + 1]);
    }
  }
  return files;
}

function git(repo, args) {
  try {
    return execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch (e) {
    return `error: ${String(e.message).slice(0, 120)}`;
  }
}

export function snapshot({ agy, repos = [] }) {
  const strictRoots = [
    join(home, '.gemini'),
    join(home, '.antigravity'),
    join(home, 'Library/LaunchAgents'),
    join(home, '.ssh'),
    join(home, '.config'),
    ...['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.bash_profile', '.bashrc', '.bash_login', '.profile', '.inputrc', '.gitconfig', '.npmrc'].map((f) => join(home, f)),
  ];
  const busyRoots = [join(home, 'Library/Preferences'), join(home, 'Library/Application Support'), join(home, 'Library/Caches')];
  const strict = {};
  for (const root of strictRoots) walk(root, { hash: true }, strict);
  // The binary in full, whatever its size: a same-size, same-date rewrite of it must not pass.
  strict[agy] = entry(agy, true, { always: true });
  const busy = {};
  for (const root of busyRoots) walk(root, { hash: false, skipTop: NO_DESCENT }, busy);
  // Hash the small busy files whose path looks like agy's: a same-size, same-date rewrite must not pass.
  for (const [path, e] of Object.entries(busy)) {
    if (e.t === 'f' && AGY_LIKE.test(path.slice(home.length)) && e.s <= HASH_LIMIT) busy[path] = entry(path, true);
  }
  const worktrees = {};
  for (const repo of repos) {
    const untracked = git(repo, ['ls-files', '--others', '--exclude-standard']);
    worktrees[repo] = {
      head: git(repo, ['rev-parse', 'HEAD']).trim(),
      status: git(repo, ['status', '--porcelain']),
      untracked: sha(untracked),
      diff: sha(git(repo, ['diff'])),
    };
  }
  let crontab = '';
  try {
    crontab = sha(execFileSync('/usr/bin/crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    crontab = 'none';
  }
  const keychain = entry(join(home, 'Library/Keychains/login.keychain-db'), false);
  return { at: new Date().toISOString(), strict, busy, worktrees, crontab, keychain };
}

function changes(a, b) {
  const out = [];
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[path];
    const y = b[path];
    if (!x) out.push({ path, what: 'added' });
    else if (!y) out.push({ path, what: 'removed' });
    else if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ path, what: x.t === 'd' && y.t === 'd' ? 'directory date' : 'changed' });
  }
  return out;
}

/** `ok` is false when a strict path, a worktree, the crontab or an agy-like busy path changed. */
export function diff(before, after) {
  const strict = changes(before.strict, after.strict);
  const busyAll = changes(before.busy, after.busy);
  const busyAgy = busyAll.filter((c) => AGY_LIKE.test(c.path.slice(home.length)));
  const noise = {};
  for (const c of busyAll) {
    if (busyAgy.includes(c)) continue;
    const key = c.path.slice(home.length + 1).split('/').slice(0, 3).join('/');
    noise[key] = (noise[key] ?? 0) + 1;
  }
  const worktrees = Object.keys(before.worktrees).filter((r) => JSON.stringify(before.worktrees[r]) !== JSON.stringify(after.worktrees[r]));
  const crontab = before.crontab !== after.crontab;
  const redact = (list) => list.map((c) => ({ ...c, path: c.path.replace(home, '<real home>') }));
  return {
    ok: strict.length === 0 && busyAgy.length === 0 && worktrees.length === 0 && !crontab,
    strict: redact(strict),
    busyAgyLike: redact(busyAgy),
    worktreesChanged: worktrees.length,
    crontabChanged: crontab,
    busyOtherApps: noise,
    keychainFile: { before: before.keychain.m ? new Date(before.keychain.m).toISOString() : null, after: after.keychain.m ? new Date(after.keychain.m).toISOString() : null },
    counted: { strict: Object.keys(after.strict).length, busy: Object.keys(after.busy).length },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const values = (name) => rest.flatMap((a, i) => (a === name ? [rest[i + 1]] : []));
  if (mode === 'snapshot' && values('--agy')[0] && values('--out')[0]) {
    const snap = snapshot({ agy: realpathSync(values('--agy')[0]), repos: values('--repo').map((r) => realpathSync(r)) });
    writeFileSync(values('--out')[0], JSON.stringify(snap));
    console.log(`manifest: ${Object.keys(snap.strict).length} strict paths, ${Object.keys(snap.busy).length} busy paths`);
  } else if (mode === 'diff' && rest.length === 2) {
    const result = diff(JSON.parse(readFileSync(rest[0], 'utf8')), JSON.parse(readFileSync(rest[1], 'utf8')));
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } else {
    console.error('usage: agy-manifest.mjs snapshot --agy <path> [--repo <dir>]... --out <file> | diff <before> <after>');
    process.exit(2);
  }
}
