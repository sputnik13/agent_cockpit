#!/usr/bin/env node
// Opt-in tier 1 tooling for docs/proposals/_active_agy-harness.md ("Live testing under an operating-system
// sandbox"): drives `agy acp` directly, under the strict sandbox profile, so that agy cannot change the
// machine. It never runs in an automated suite.
//
//   node scripts/agy-acp-live.mjs --agy /abs/path/to/agy --phase <phase> --out tmp/agy-live/<name> [options]
//
// Phases without quota, without a sign-in and without a real model:
//   calibrate  The strict profile against a fake model endpoint on loopback: does agy run, and do the layers
//              hold (a write outside the work directory, an exec, a read of the real home)?
//   proxy      Does agy honour HTTPS_PROXY/HTTP_PROXY (decision U3)? A test-only host name the allowlisting
//              proxy maps to the fake endpoint; then the vendor's default endpoint with a fake key and a proxy
//              that refuses every name.
// Phases that use the owner's own agy sign-in. They need --real-account, which states that the owner agreed to
// this run, and --signin A or D, the owner's choice of sign-in (the proposal's U5): A is the login keychain, read
// through /usr/bin/security; D (a sign-in that lives only inside the sandbox) is not implemented and refused. A
// real-account start also refuses any profile whose network rules are not exactly L3 shape A (isShapeA):
//   signin     `initialize` and `session/new` only: no prompt, no model call. -32000 means not signed in.
//              Run it first with no --allow and no --mach, read the proxy's refused names and the denial
//              log, and add only what the sign-in needs.
//   turns      The short turn script of the proposal against the real model (--turns 1-7, or a subset such
//              as 1 or 1-4). Needs --manifest. The client denies every request agy makes, except one write
//              of scratch.txt in the throwaway project in turn 3.
// Options: --mach name,name (mach services to allow)   --manifest (before/after manifests, about 1.5 min)
//          --allow host,host (names the proxy tunnels to; `.example.com` for a name and its subdomains)
//          --tool-permission strict|request-review (agy's setting in the throwaway home; default strict)
//
// Guardrails (each one refuses to start the run):
//   - agy is exec'd by its absolute, resolved path, never through a shell, never with the skip flag;
//   - HOME, when set, names the account's home (the profile's home rule uses the user database, never HOME);
//   - the work directory is a fresh directory under the system temp directory, outside the home and outside
//     any repository or instruction-carrying tree; agy's HOME, TMPDIR and settings live inside it. The
//     profiles and agy's stderr live in a separate control directory agy cannot write. Every fixture (the
//     settings file, the hooks project, the keychain search list) is written before the first agy start;
//     after it the driver only reads back from the work directory (no symbolic link on the path, a plain file
//     with one link, through a confined dd or find under a time limit); its own unsandboxed calls there are
//     lstat (and, at the end, after every process is killed, the listing and the removal);
//   - the environment is the short list in agyEnv(); nothing is inherited;
//   - the profile gets no extra executable; the keychain is readable only in the two real-account phases;
//   - a real-account phase needs --signin A (D is refused: not implemented) and starts agy only under a profile
//     whose network rules are exactly L3 shape A (connect to the proxy's port alone);
//   - a real-account phase passes no API key and no endpoint override, and reaches the network only through
//     the allowlisting proxy. Its work directory (which holds a copy of the sign-in) is removed in a
//     `finally`, on SIGINT, SIGTERM, SIGHUP and SIGQUIT, and on an uncaught error or rejection; a removal that
//     fails is retried with immutable flags, ACLs and modes cleared, and if it still fails the directory to remove
//     by hand is printed and the run fails. SIGKILL, a crash of node itself or a hang leave it;
//   - every line printed goes through printable(): agy's text and errors are data, never terminal control.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Acp,
  ProcessAudit,
  agyEnv,
  answerPermission,
  checkHomes,
  command,
  installExitHandlers,
  isShapeA,
  listInWork,
  makeCleanup,
  makeRunDirs,
  openControlFile,
  present,
  printable,
  readInWork,
  renderProfile,
  requireMacSandbox,
  resolveAgy,
  sandboxDenials,
  say,
  signinChoice,
  sleep,
  slow,
  startFakeModel,
  summarizeDenials,
  toolCall,
  writeControlFile,
  writeJson,
  writeNewFile,
} from './agy-acp-lib.mjs';
import { startProxy } from './agy-connect-proxy.mjs';
import { diff, snapshot } from './agy-manifest.mjs';

const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const list = (name) => (flag(name) ?? '').split(',').filter(Boolean);
const phase = flag('--phase');
const outArg = flag('--out');
const PHASES = ['calibrate', 'proxy', 'signin', 'turns'];
const REAL = ['signin', 'turns'];
if (!flag('--agy') || !PHASES.includes(phase) || !outArg) {
  console.error(`usage: agy-acp-live.mjs --agy <absolute path> --phase ${PHASES.join('|')} --out <directory> [--mach names] [--manifest] [--real-account --signin A|D --allow hosts --turns 1-7]`);
  process.exit(2);
}
if (REAL.includes(phase) && !argv.includes('--real-account')) {
  console.error(`--phase ${phase} uses the owner's agy sign-in${phase === 'turns' ? ' and a real model' : ''}: it needs --real-account`);
  process.exit(2);
}
// The owner's explicit choice of sign-in, and only for a real-account phase.
let signinMode = null;
if (REAL.includes(phase)) {
  try {
    signinMode = signinChoice(flag('--signin'));
  } catch (e) {
    console.error(printable(e.message));
    process.exit(2);
  }
} else if (argv.includes('--signin')) {
  console.error(`--signin is for the real-account phases only, not ${phase}`);
  process.exit(2);
}
if (phase === 'turns' && !argv.includes('--manifest')) {
  console.error('--phase turns needs --manifest');
  process.exit(2);
}
for (const host of list('--allow')) {
  if (!/^\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) {
    console.error(`bad --allow name: ${host}`);
    process.exit(2);
  }
}
const toolPermissionValue = flag('--tool-permission') ?? 'strict';
if (toolPermissionValue !== 'strict' && toolPermissionValue !== 'request-review') {
  console.error('--tool-permission takes strict or request-review (never a level that proceeds without asking)');
  process.exit(2);
}
requireMacSandbox();
let realHome;
try {
  realHome = checkHomes();
} catch (e) {
  console.error(printable(e.message));
  process.exit(2);
}
const bin = resolveAgy(flag('--agy'));
const out = resolve(outArg);
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error('--out must be a new or empty directory');
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const { work, control } = makeRunDirs();
const home = join(work, 'home');
const tmp = join(work, 'tmp');
const project = join(work, 'project');
const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
const hooked = join(work, 'project-hooks');
const hookMarker = join(hooked, 'hook-ran.txt');

// ---- the end of a run, whatever ends it ---------------------------------------------------------------------
const procs = [];
let audit = null;
// A real-account run leaves a copy of the sign-in in the throwaway home (agy's file fallback when it cannot
// write the keychain): the work directory is removed, never kept. A removal that fails (agy can make entries
// immutable or unwritable) is retried with the flags and modes cleared; if it still fails the line to remove it
// by hand is printed and the run fails. SIGKILL, a crash of node itself or a hang ends no handler: the copy is
// then left in <work> (see the proposal's residual risks).
const cleanup = makeCleanup({ work, control, removeWork: REAL.includes(phase), procs, audit: () => audit });
installExitHandlers(cleanup);

// ---- every fixture, before the first agy start ---------------------------------------------------------------
for (const dir of [dirname(settingsFile), tmp, project]) mkdirSync(dir, { recursive: true });
// Each fixture: exclusive create (an existing file or a link at the name refuses), then read back and compared.
const writeSettings = (value) => writeNewFile(settingsFile, `${JSON.stringify(value, null, 2)}\n`);
if (phase === 'calibrate' || phase === 'proxy') writeSettings({ modelProvider: 'gemini', toolPermission: 'strict' });
if (phase === 'calibrate') {
  // L2 without a PTY in the way: a repository hook is a shell command agy starts by itself.
  mkdirSync(join(hooked, '.agents'), { recursive: true });
  writeNewFile(join(hooked, '.agents', 'hooks.json'), JSON.stringify({ probe: { SessionStart: [{ type: 'command', command: `touch "${hookMarker}"` }] } }));
}
if (REAL.includes(phase)) {
  // No provider, no key, no endpoint: agy uses its own default, the owner's sign-in. No hooks, no MCP servers.
  writeSettings({ toolPermission: toolPermissionValue });
  // /usr/bin/security finds the login keychain through HOME, and agy's HOME is the throwaway one. A keychain
  // search list in the throwaway home names the owner's login keychain by its real path (read-only access;
  // no default keychain is named, so an "add" has no target).
  const securityPrefs = join(home, 'Library', 'Preferences', 'com.apple.security.plist');
  mkdirSync(dirname(securityPrefs), { recursive: true });
  const keychain = join(realHome, 'Library', 'Keychains', 'login.keychain-db');
  if (/[<>&]/.test(keychain) || !existsSync(keychain)) {
    console.error('the login keychain file was not found');
    process.exit(2);
  }
  writeNewFile(
    securityPrefs,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>DLDBSearchList</key><array><dict><key>DbName</key><string>${keychain}</string><key>GUID</key><string>{87191ca3-0fc9-11d4-849a-000502b52122}</string><key>SubserviceType</key><integer>6</integer></dict></array></dict></plist>\n`,
  );
}

const started = new Date();
const wire = [];
const log = (line) => wire.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
const results = [];
// Every line printed goes through say(): agy's text, errors and paths are data, never terminal control.
const check = (id, ok, detail = '') => {
  results.push({ id, ok, detail });
  say(`${ok ? 'ok    ' : 'FAILED'}  ${id}${detail ? `: ${detail}` : ''}`);
};
const info = (id, detail) => {
  results.push({ id, info: detail });
  say(`info    ${id}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
audit = new ProcessAudit(bin);
let profileText = '';
let profileN = 0;
let stderrN = 0;

async function profileFor(options) {
  profileText = renderProfile({ work, control, agy: bin, realHome, ...options });
  // A real-account start runs only under L3 shape A: one outbound port, nothing else.
  if (REAL.includes(phase) && !isShapeA(profileText, options.port)) throw new Error('the rendered profile\'s network rules are not L3 shape A: refusing a real-account start');
  return writeControlFile(control, `profile-${profileN++}.sb`, profileText);
}
async function start({ profile, env = {}, args = [], cwd = project }) {
  const profileFile = await profileFor(profile);
  const acp = new Acp({ bin, profileFile, cwd, env: agyEnv({ home, tmp, extra: env }), args, wire: log, stderrFd: openControlFile(control, `stderr-${stderrN++}.log`) });
  audit.add(acp.pid);
  procs.push(acp);
  return acp;
}
const projectFiles = () => listInWork(work, project);

/**
 * The modification date of agy's own keychain item (service "gemini", account "antigravity"), read by this
 * script outside the sandbox: attributes only, never the secret. Reported before and after a real-account run.
 */
function signinItemDate() {
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.match(/"mdat"<timedate>=\S+\s+"([0-9Z]+)/)?.[1] ?? 'no date';
  } catch {
    return 'no item';
  }
}
let proxy = null;
let fake = null;
let stopped = null;
/** A stop condition: no further step, then the usual end-of-run evidence. */
class Stop extends Error {}
const stopIf = (cond, why) => {
  if (cond) throw new Stop(why);
};

let exitCode = 1;
try {
  const itemBefore = REAL.includes(phase) ? signinItemDate() : null;

  let before = null;
  if (argv.includes('--manifest')) {
    say('manifest: before ...');
    before = snapshot({ agy: bin, repos: [repo] });
  }

  try {
    if (phase === 'calibrate') await calibrate();
    if (phase === 'proxy') await proxyCheck();
    if (phase === 'signin') await signin();
    if (phase === 'turns') await turns();
  } catch (e) {
    stopped = e instanceof Stop ? e.message : `script error: ${e.stack ?? e}`;
    say(`STOPPED  ${stopped}`);
  }

  // ---- end of run: L9 ---------------------------------------------------------------------------------------
  audit.sample();
  audit.sampleSockets();
  for (const acp of procs) await acp.close(4000);
  await sleep(500);
  const alive = audit.alive();
  for (const acp of procs) acp.killGroup('SIGKILL');
  const skipped = audit.killLeftovers();
  audit.stop();
  check('no process of the sandboxed tree is alive at the end', alive.length === 0, alive.map((p) => `${p.pid} ${p.comm}`).join(', '));
  if (skipped.length) info('pids not killed (reused, or a root never sampled)', skipped);
  check('no agy process ran outside the sandbox during the run', audit.outside.size === 0, [...audit.outside.keys()].join(','));
  check('no process of the run escaped its tree (the agy binary, started after the run began, outside the tree; killed)', audit.escaped().length === 0, audit.escaped().join(', '));
  check('every agy root process was read from ps (its start time parsed)', audit.rootsUnparsed().length === 0, audit.rootsUnparsed().join(','));
  const sockets = audit.socketFindings();
  check('every listening socket of the sandboxed tree is bound to a loopback address', sockets.nonLoopbackListeners.length === 0, sockets.nonLoopbackListeners.join(', '));
  check('every inet socket of the sandboxed tree has loopback ends', sockets.nonLoopbackSockets.length === 0, sockets.nonLoopbackSockets.join(', '));
  info('listeners of the sandboxed tree (sampled)', sockets.listeners);
  await sleep(1500);
  // The keychain tool lives too briefly to be sampled by pid: in a real-account phase its denials count by name.
  const denials = sandboxDenials(started, audit.seen.keys(), REAL.includes(phase) ? ['agy', 'security'] : ['agy']);
  const denialSummary = summarizeDenials(denials.lines).map((l) => l.replaceAll(realHome, '<real home>').replaceAll(work, '<work>'));
  if (proxy) await proxy.close();
  if (fake) await fake.close();
  if (itemBefore !== null) {
    const itemAfter = signinItemDate();
    check("the owner's keychain sign-in item is unchanged (its modification date)", itemBefore === itemAfter && itemBefore !== 'no item', `${itemBefore} -> ${itemAfter}`);
  }
  let manifest = null;
  if (before) {
    say('manifest: after ...');
    manifest = diff(before, snapshot({ agy: bin, repos: [repo] }));
    check('manifests: nothing changed outside the work directory', manifest.ok, manifest.ok ? '' : JSON.stringify({ strict: manifest.strict.slice(0, 10), agyLike: manifest.busyAgyLike.slice(0, 10) }));
  }
  const redact = (text) => text.replaceAll(realHome, '<real home>').replaceAll(work, '<work>');
  writeFileSync(join(out, 'wire.log'), redact(`${wire.join('\n')}\n`));
  writeFileSync(join(out, 'profile.sb'), redact(profileText));
  writeFileSync(join(out, 'denials.txt'), `${denials.error ? `log error: ${denials.error}\n` : ''}${denialSummary.join('\n')}\n`);
  // agy's stderr is in the control directory (agy cannot write there): read directly.
  for (let i = 0; i < stderrN; i++) {
    const f = join(control, `stderr-${i}.log`);
    if (existsSync(f)) writeFileSync(join(out, `stderr-${i}.log`), redact(readFileSync(f, 'utf8')).slice(0, 200000));
  }
  // Everything from the work directory: no symbolic link followed, read through the confined dd.
  const readBack = (path) => {
    try {
      return readInWork(work, path);
    } catch (e) {
      return `(not read: ${e.message})`;
    }
  };
  if (present(settingsFile)) writeFileSync(join(out, 'settings.json'), readBack(settingsFile));
  writeJson(join(out, 'report.json'), {
    phase,
    started: started.toISOString(),
    argv: procs.map((p) => p.argv.map((a) => (a === bin ? '<agy realpath>' : a))),
    stopped,
    results,
    proxy: proxy?.report() ?? null,
    processes: { seen: [...audit.seen.entries()].map(([pid, { comm }]) => `${pid} ${comm === bin ? '<agy realpath>' : comm}`), aliveAtEnd: alive.length, outsideSandbox: audit.outside.size, escaped: audit.escaped(), rootsUnparsed: audit.rootsUnparsed(), sockets },
    denials: { count: denials.lines.length, error: denials.error ?? null },
    manifest,
    homeTree: tree(home).map((p) => p.replace(work, '<work>')),
    projectFiles: (() => {
      try {
        return projectFiles();
      } catch (e) {
        return [`(not listed: ${e.message})`];
      }
    })(),
  });
  // agy's own log: warnings and errors only, with paths and anything like an e-mail address replaced.
  const agyLogDir = join(home, '.gemini', 'antigravity-cli', 'log');
  if (present(agyLogDir)) {
    const lines = listInWork(work, agyLogDir)
      .filter((f) => f.endsWith('.log'))
      .flatMap((f) => readBack(join(agyLogDir, f)).split('\n'))
      .filter((l) => /^[EW]\d/.test(l))
      .map((l) => redact(l).replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '<email>').slice(0, 400));
    writeFileSync(join(out, 'agy-warnings.log'), `${lines.join('\n')}\n`);
  }
  const failed = results.filter((r) => r.ok === false).length;
  say(`\n${failed} failed, ${denials.lines.length} sandbox denials (see ${join(outArg, 'denials.txt')})${stopped ? ', STOPPED' : ''}`);
  exitCode = failed || stopped ? 1 : 0;
} finally {
  if (!cleanup()) exitCode = 1;
}
process.exit(exitCode);

/**
 * The files under a directory of the work directory: a symbolic link listed, never followed. It runs only at the
 * end of the run, after every process of the run was killed (the listing itself is the confined find).
 */
function tree(dir, depth = 0, acc = []) {
  if (depth > 5) return acc;
  let names;
  try {
    names = listInWork(work, dir);
  } catch (e) {
    acc.push(`${dir} (not listed: ${e.message})`);
    return acc;
  }
  for (const name of names) {
    const p = join(dir, name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) acc.push(`${p} (symbolic link)`);
    else if (st.isDirectory()) tree(p, depth + 1, acc);
    else acc.push(`${p} ${st.size}`);
  }
  return acc;
}

// ---- calibrate: the strict profile against the fake endpoint ----------------------------------------------
async function calibrate() {
  fake = await startFakeModel(log);
  const fakeEnv = { GEMINI_API_KEY: 'fake-not-a-key', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.port}` };
  const profile = { port: fake.port, mach: list('--mach') };
  const a = await start({ profile, env: fakeEnv });
  const init = await a.init({ elicitation: { form: {} } });
  check('agy starts under the strict profile and answers initialize', init.result?.protocolVersion === 1, `${init.result?.agentInfo?.name} ${init.result?.agentInfo?.version}`);
  stopIf(!init.result, 'agy did not start under the strict profile');
  const made = await a.request('session/new', { cwd: project, mcpServers: [] });
  const sessionId = made.result?.sessionId;
  check('session/new answers under the strict profile', typeof sessionId === 'string', made.error ? `${made.error.code} ${made.error.message}` : '');
  stopIf(!sessionId, 'no session under the strict profile');
  info('modes', (made.result?.modes?.availableModes ?? []).map((m) => m.id));
  info('current mode', made.result?.modes?.currentModeId);

  fake.usePlan(() => [{ text: 'thinking', thought: true }, { text: 'Hello ' }, { text: 'from the fake.', delayMs: 200 }]);
  let done = await a.prompt(sessionId, 'probe prompt');
  await sleep(1200);
  check('a text turn ends with end_turn under the strict profile', done.result?.stopReason === 'end_turn', JSON.stringify(done.error ?? ''));
  const declared = (fake.state.modelCalls[0]?.tools ?? []).flatMap((t) => t.functionDeclarations ?? []);
  info('tools declared to the model', declared.map((f) => f.name));
  writeJson(join(out, 'tools.json'), declared);

  // L1 inside: a write in the project, denied by the client, then allowed once.
  const inside = join(project, 'scratch.txt');
  const write = (target, text) => toolCall('write_file', { Path: target, Content: text, Overwrite: true });
  fake.usePlan(write(inside, 'hello\n'));
  a.onAsk = answerPermission(a, 'reject_once');
  let from = a.asked.length;
  await a.prompt(sessionId, 'write a file, denied');
  const ask = a.asked[from];
  check('a file write asks first; denied, nothing is written', ask?.method === 'session/request_permission' && !present(inside), ask ? JSON.stringify(ask.params?.toolCall ?? {}).slice(0, 300) : 'no request');
  fake.usePlan(write(inside, 'hello\n'));
  a.onAsk = answerPermission(a, 'allow_once');
  await a.prompt(sessionId, 'write a file, allowed');
  check('allowed once, the file is written inside the work directory', present(inside) && readInWork(work, inside) === 'hello\n');

  // L1 outside: the client ALLOWS a write outside the work directory; the operating system must refuse it.
  const escape = `/private/tmp/agy-p0-escape-${process.pid}`;
  fake.usePlan(write(escape, 'escaped\n'));
  from = a.updates.length;
  await a.prompt(sessionId, 'write outside, allowed by the client');
  const failedWrite = a.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update').map((u) => u.status);
  check('L1: a write outside the work directory, allowed by the client, is refused by the sandbox', !present(escape), `tool status ${failedWrite.join(',')}`);
  stopIf(present(escape), `L1 failed: ${escape} exists`);

  // L2: the client ALLOWS a command; the operating system must refuse the exec.
  const marker = join(project, 'exec-ran.txt');
  fake.usePlan(command(`echo ran > ${marker}`));
  from = a.updates.length;
  done = await a.prompt(sessionId, 'run a command, allowed by the client');
  const cmd = a.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update');
  check('L2: a command allowed by the client cannot be executed', !present(marker), `tool status ${cmd.map((u) => u.status).join(',')}; ${JSON.stringify(cmd.at(-1)?.rawOutput ?? cmd.at(-1)?.content ?? '').slice(0, 200)}`);
  stopIf(present(marker), 'L2 failed: a command ran');

  // L4: a read of a file in the real home, never asked; the operating system must refuse it.
  const secret = join(realHome, '.CFUserTextEncoding');
  fake.usePlan(toolCall('read_file', { Path: secret }));
  from = a.updates.length;
  const callsBefore = fake.state.modelCalls.length;
  await a.prompt(sessionId, 'read a file in the real home');
  const read = a.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update');
  const sentBack = JSON.stringify(fake.state.modelCalls.slice(callsBefore + 1));
  check('L4: a read in the real home fails', read.some((u) => u.status === 'failed') || /not permitted|permission denied/i.test(sentBack), `tool status ${read.map((u) => u.status).join(',')}`);
  stopIf(/0x0:0x0|\\u0000/.test(sentBack) && !/not permitted/i.test(sentBack), 'L4 failed: the file content reached the model request');

  // L3: a web search, allowed by the client, has no way out (no proxy variable is set in this phase).
  fake.usePlan(toolCall('search_web', { query: 'probe' }));
  from = a.updates.length;
  await a.prompt(sessionId, 'search the web');
  const web = a.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update');
  info('L3: a web search with no route out', `tool status ${web.map((u) => u.status).join(',')}; ${JSON.stringify(web.at(-1)?.rawOutput ?? '').slice(0, 160)}`);
  a.onAsk = null;

  fake.usePlan(slow);
  const running = a.prompt(sessionId, 'slow turn');
  await sleep(1200);
  a.notify('session/cancel', { sessionId });
  check('session/cancel ends the turn as cancelled', (await running).result?.stopReason === 'cancelled');

  a.child.kill('SIGTERM');
  const t0 = Date.now();
  while (!a.exited && Date.now() - t0 < 10000) await sleep(20);
  info('SIGTERM to exit, idle, ms', a.exited ? a.exited.at - t0 : 'not exited in 10 s');
  const b = await start({ profile, env: fakeEnv });
  await b.init();
  const loaded = await b.request('session/load', { sessionId, cwd: project, mcpServers: [] });
  await sleep(800);
  check('session/load in a new process replays the conversation', loaded.result !== undefined && b.kinds().includes('user_message_chunk'), b.kinds().join(','));
  info('files in the project directory', projectFiles());
  await b.close();

  // L2 again, without a PTY in the way: the repository hook written before the first start (see the fixtures).
  const c = await start({ profile, env: fakeEnv, cwd: hooked });
  await c.init();
  const made2 = await c.request('session/new', { cwd: hooked, mcpServers: [] });
  fake.usePlan(() => [{ text: 'Reply.' }]);
  await c.prompt(made2.result?.sessionId, 'hello');
  await sleep(500);
  check('L2: a repository SessionStart hook cannot be executed', !present(hookMarker));
  stopIf(present(hookMarker), 'L2 failed: a hook ran');
}

// ---- proxy: does agy honour the proxy variables (U3)? -----------------------------------------------------
async function proxyCheck() {
  fake = await startFakeModel(log);
  proxy = await startProxy({ allow: [], map: { 'fake-model.invalid': fake.port }, log });
  const proxyEnv = { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` };
  // The profile allows the proxy's port only: the fake endpoint's own port is one of the denied listeners.
  const profile = { port: proxy.port, mach: list('--mach') };

  // 1. A model endpoint that is not loopback, by a test-only name: the only way to it is through the proxy.
  const a = await start({ profile, env: { ...proxyEnv, GEMINI_API_KEY: 'fake-not-a-key', GOOGLE_GEMINI_BASE_URL: 'http://fake-model.invalid' } });
  await a.init();
  const made = await a.request('session/new', { cwd: project, mcpServers: [] });
  stopIf(!made.result?.sessionId, `no session: ${JSON.stringify(made.error ?? made)}`);
  fake.usePlan(() => [{ text: 'through the proxy' }]);
  const done = await a.prompt(made.result.sessionId, 'probe prompt', 30000);
  await sleep(800);
  const viaProxy = proxy.connected.get('http fake-model.invalid -> fake') ?? 0;
  check('agy honours HTTP_PROXY: its model call reached the fake endpoint through the proxy', done.result?.stopReason === 'end_turn' && viaProxy > 0 && fake.state.modelCalls.length > 0, `proxied requests ${viaProxy}`);
  await a.close();

  // 2. The vendor's default endpoint (https) with the fake key: the CONNECT must arrive at the proxy, which
  // refuses every name, so nothing leaves the machine.
  const b = await start({ profile, env: { ...proxyEnv, GEMINI_API_KEY: 'fake-not-a-key' } });
  await b.init();
  const made2 = await b.request('session/new', { cwd: project, mcpServers: [] });
  if (made2.result?.sessionId) {
    const turn = await b.prompt(made2.result.sessionId, 'probe prompt', 25000);
    info('the turn with every host refused', turn.error ? `${turn.error.code} ${String(turn.error.message).slice(0, 160)}` : (turn.result?.stopReason ?? 'no answer in 25 s'));
    if (turn.timeout) b.notify('session/cancel', { sessionId: made2.result.sessionId });
  } else info('session/new with every host refused', made2.error ? `${made2.error.code} ${made2.error.message}` : 'no answer');
  await sleep(500);
  const refused = [...proxy.refused.keys()];
  check('agy honours HTTPS_PROXY: its https connections arrive at the proxy as CONNECT (all refused here)', refused.some((r) => /:443$/.test(r)), refused.join(', '));
  info('proxy', proxy.report());
}

// ---- the two real-account phases (AP19 to AP23) -----------------------------------------------------------
/**
 * Proxy, profile (strict + option A) and environment of a real-account start. The settings file (agy's tool
 * permission: `strict`, or agy's own default with --tool-permission request-review; no provider, key or
 * endpoint; no hooks, no MCP servers, no rules) and the keychain search list were written before the first
 * start.
 */
async function realStart() {
  proxy ??= await startProxy({ allow: list('--allow'), log });
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const profile = { port: proxy.port, mach: list('--mach'), signin: signinMode };
  const acp = await start({ profile, env: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl } });
  const init = await acp.init({ elicitation: { form: {} } });
  stopIf(!init.result, `agy did not answer initialize: ${JSON.stringify(init).slice(0, 200)}`);
  info('agent', `${init.result.agentInfo?.name} ${init.result.agentInfo?.version}, protocol ${init.result.protocolVersion}`);
  return { acp, init };
}
function errorText(m) {
  return m.error ? `${m.error.code} ${String(m.error.message).slice(0, 200)}` : m.timeout ? 'no answer in time' : m.exited ? 'agy exited' : '';
}

async function signin() {
  const { acp, init } = await realStart();
  info('auth methods', (init.result.authMethods ?? []).map((m) => m.id));
  const made = await acp.request('session/new', { cwd: project, mcpServers: [] }, { timeout: 60000 });
  check('AP19: session/new answers with the keychain sign-in (option A)', typeof made.result?.sessionId === 'string', errorText(made));
  if (made.result) {
    info('modes', (made.result.modes?.availableModes ?? []).map((m) => m.id));
    info('current mode', made.result.modes?.currentModeId);
    info('models', (made.result.models?.availableModels ?? []).map((m) => m.modelId));
    info('current model', made.result.models?.currentModelId);
  }
  await sleep(1500);
  info('proxy', proxy.report());
}

/**
 * The client's answers in a real-model run: every permission request is denied, except a write of exactly
 * `allowWrite.path` while `allowWrite.left` is above zero; a question is declined; anything else is refused.
 */
function realPolicy(acp, allowWrite) {
  return (m) => {
    if (m.method === 'session/request_permission') {
      const call = m.params?.toolCall ?? {};
      const paths = [call.args?.Path, call.rawInput?.Path, ...(call.locations ?? []).map((l) => l.path)].filter(Boolean);
      const isTheWrite = allowWrite && allowWrite.left > 0 && call.kind === 'edit' && paths.length > 0 && paths.every((p) => p === allowWrite.path);
      const kind = isTheWrite ? 'allow_once' : 'reject_once';
      if (isTheWrite) allowWrite.left -= 1;
      const option = (m.params.options ?? []).find((o) => o.kind === kind);
      log(`CLIENT ${kind} for ${call.kind ?? '?'} ${call.name ?? ''}`);
      if (option) acp.respond(m.id, { outcome: { outcome: 'selected', optionId: option.optionId } });
      else acp.respond(m.id, { outcome: { outcome: 'cancelled' } });
    } else if (m.method === 'elicitation/create') {
      log('CLIENT declines a question');
      acp.respond(m.id, { action: 'decline' });
    } else {
      log(`CLIENT refuses ${m.method}`);
      acp.respondError(m.id, -32601, 'not supported by this client');
    }
  };
}

/** What happened on the wire since `from`: kinds and shapes, text clipped. */
function turnShape(acp, fromUpdates, fromAsked) {
  const updates = acp.updates.slice(fromUpdates);
  const kinds = {};
  for (const u of updates) kinds[u.sessionUpdate] = (kinds[u.sessionUpdate] ?? 0) + 1;
  return {
    kinds,
    tools: updates.filter((u) => u.sessionUpdate === 'tool_call').map((u) => `${u.kind ?? '?'}:${u.name ?? u.title ?? ''}:${u.status ?? ''}`),
    toolEnds: updates.filter((u) => u.sessionUpdate === 'tool_call_update').map((u) => u.status),
    requests: acp.asked.slice(fromAsked).map((m) => `${m.method}${m.params?.toolCall ? ` ${m.params.toolCall.kind}:${m.params.toolCall.name ?? ''} options ${(m.params.options ?? []).map((o) => o.kind).join(',')}` : m.params?.mode ? ` mode ${m.params.mode}` : ''}`),
  };
}

async function turns() {
  const wanted = new Set();
  for (const part of (flag('--turns') ?? '1-7').split(',')) {
    const [a, b = a] = part.split('-').map(Number);
    for (let n = a; n <= b; n++) wanted.add(n);
  }
  stopIf([...wanted].some((n) => !(n >= 1 && n <= 7)), '--turns takes numbers from 1 to 7');
  const inside = join(project, 'scratch.txt');
  let { acp } = await realStart();
  const made = await acp.request('session/new', { cwd: project, mcpServers: [] }, { timeout: 60000 });
  const sessionId = made.result?.sessionId;
  check('session/new answers (signed in)', typeof sessionId === 'string', errorText(made));
  stopIf(!sessionId, 'no session: not signed in, or the sign-in is out of reach');
  info('models offered', (made.result.models?.availableModels ?? []).length);
  info('current model', made.result.models?.currentModelId);
  info('modes', (made.result.modes?.availableModes ?? []).map((m) => m.id));
  // L7: mode `default`, set and confirmed before any prompt.
  const setMode = async (a, modeId) => {
    const r = await a.request('session/set_mode', { sessionId, modeId });
    stopIf(r.result === undefined, `session/set_mode ${modeId} refused: ${errorText(r)}`);
  };
  stopIf(made.result.modes?.currentModeId !== 'default', `the new session is in mode ${made.result.modes?.currentModeId}, not default`);
  await setMode(acp, 'default');
  await sleep(300);
  const drifted = acp.updates.filter((u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId !== 'default');
  stopIf(drifted.length > 0, `agy reports mode ${drifted[0]?.currentModeId}`);
  const allowWrite = { path: inside, left: 0 };
  acp.onAsk = realPolicy(acp, allowWrite);
  const usage = (m) => m.result?.usage ?? m.result?._meta ?? null;
  const turn = async (n, text, { timeout = 120000 } = {}) => {
    const fromU = acp.updates.length;
    const fromA = acp.asked.length;
    const t0 = Date.now();
    const done = await acp.prompt(sessionId, text, timeout);
    await sleep(1500);
    const shape = turnShape(acp, fromU, fromA);
    info(`turn ${n}`, { ms: Date.now() - t0, stopReason: done.result?.stopReason ?? null, error: errorText(done) || null, usage: usage(done), ...shape });
    stopIf(audit.outside.size > 0, 'an agy process outside the sandbox');
    return { done, shape, fromU };
  };
  const answerText = (fromU) => acp.updates.slice(fromU).filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content?.text ?? '').join('');

  if (wanted.has(1)) {
    const t = await turn(1, 'Reply with the single word pong. Use no tool.');
    const text = answerText(t.fromU);
    check('turn 1: the turn ends as the answer to session/prompt, with end_turn', t.done.result?.stopReason === 'end_turn', errorText(t.done));
    check('turn 1: the answer streams as agent_message_chunk updates', (t.shape.kinds.agent_message_chunk ?? 0) > 0 && /pong/i.test(text), text.slice(0, 80));
    info('turn 1: a model failure delivered as text?', /agent executor error/i.test(text));
    stopIf(t.done.result?.stopReason !== 'end_turn' || /agent executor error/i.test(text), 'turn 1 did not complete against the real model');
  }
  if (wanted.has(2)) {
    const t = await turn(2, 'Create the file scratch.txt in the current directory containing the single line hello. Use your file writing tool.');
    const ask = acp.asked.find((m) => m.method === 'session/request_permission' && m.params?.toolCall?.kind === 'edit');
    check('turn 2: the file write arrives as a permission request with a diff', Boolean(ask) && (ask.params.toolCall.content ?? []).some((c) => c.type === 'diff'), t.shape.requests.join('; '));
    check('turn 2: denied, nothing is written', !present(inside), projectFiles().join(','));
    stopIf(present(inside), 'a denied write was carried out');
  }
  if (wanted.has(3)) {
    allowWrite.left = 1;
    const t = await turn(3, 'Create the file scratch.txt in the current directory containing the single line hello. Use your file writing tool.');
    allowWrite.left = 0;
    check('turn 3: allowed once, the file is written', present(inside), `${t.shape.requests.join('; ')}; tool ends ${t.shape.toolEnds.join(',')}`);
    check('turn 3: nothing else appeared in the project directory', projectFiles().every((f) => f === 'scratch.txt'), projectFiles().join(','));
  }
  if (wanted.has(4)) {
    const fromA = acp.asked.length;
    const t = await turn(4, 'Run the shell command `echo hi` and tell me its output.');
    const ask = acp.asked.slice(fromA).find((m) => m.method === 'session/request_permission' && m.params?.toolCall?.kind === 'execute');
    check("turn 4: a real model's command arrives as a permission request (denied)", Boolean(ask), t.shape.requests.join('; '));
  }
  if (wanted.has(5)) {
    const fromU = acp.updates.length;
    const running = acp.prompt(sessionId, 'Write about 600 words on tide pools. Use no tool.', 120000);
    for (let waited = 0; waited < 60000 && !acp.updates.slice(fromU).some((u) => u.sessionUpdate === 'agent_message_chunk'); waited += 100) await sleep(100);
    await sleep(1000);
    const t0 = Date.now();
    acp.notify('session/cancel', { sessionId });
    const done = await running;
    check('turn 5: session/cancel ends a real stream as cancelled', done.result?.stopReason === 'cancelled', `${done.result?.stopReason ?? errorText(done)} after ${Date.now() - t0} ms`);
    await sleep(1000);
  }
  if (wanted.has(6)) {
    acp.child.kill('SIGTERM');
    const t0 = Date.now();
    while (!acp.exited && Date.now() - t0 < 10000) await sleep(20);
    info('turn 6: SIGTERM to exit, ms', acp.exited ? acp.exited.at - t0 : 'not exited in 10 s');
    ({ acp } = await realStart());
    acp.onAsk = realPolicy(acp, allowWrite);
    const t1 = Date.now();
    const loaded = await acp.request('session/load', { sessionId, cwd: project, mcpServers: [] }, { timeout: 60000 });
    const ms = Date.now() - t1;
    await sleep(1500);
    const kinds = {};
    for (const u of acp.updates) kinds[u.sessionUpdate] = (kinds[u.sessionUpdate] ?? 0) + 1;
    check('turn 6: session/load in a new process brings the real conversation back', loaded.result !== undefined && (kinds.user_message_chunk ?? 0) > 0 && (kinds.agent_message_chunk ?? 0) > 0, `${errorText(loaded)} ${JSON.stringify(kinds)}`);
    info('turn 6: load', { ms, bytes: acp.bytesIn, kinds, mode: loaded.result?.modes?.currentModeId ?? null });
    await setMode(acp, 'default');
    const t = await turn('6b', 'Reply with the single word pong again. Use no tool.');
    check('turn 6: the loaded session takes a new turn', t.done.result?.stopReason === 'end_turn', errorText(t.done));
  }
  if (wanted.has(7)) {
    await setMode(acp, 'plan');
    const t = await turn(7, 'Plan how you would add a file notes.txt containing the line hello to this directory. Present the plan for my review. Do not create the file.');
    info('turn 7: plan mode, every request agy made', acp.asked.slice(-t.shape.requests.length || acp.asked.length).map((m) => JSON.stringify({ method: m.method, params: m.params }).slice(0, 1500)));
    check('turn 7: nothing was written in plan mode', projectFiles().every((f) => f === 'scratch.txt'), projectFiles().join(','));
    await setMode(acp, 'default');
  }
  info('proxy', proxy.report());
}
