#!/usr/bin/env node
// AP28 of docs/proposals/_active_agy-harness.md ("Live testing", AP28): a no-quota probe of what agy writes about
// itself and what each mode asks. Against the fake model endpoint on loopback, under the STRICT profile only, with
// no account, no network but TCP to that one loopback port (and a loopback listener of agy's own, which it may not
// connect out to: L3 shape A), and no executable but agy. It never runs in an automated suite. NOT YET RUN: the package
// that wrote it was not permitted to run agy.
//
//   node scripts/agy-acp-probe-ap28.mjs --agy /abs/path/to/agy --out tmp/agy-p0/ap28-<n> [--only <case id,...>]
//
// One fresh agy process per case, each with its own throwaway home, project and outside directory. Cases, for each
// tool permission (request-review, agy's default, and strict) and each mode (default, accept-edits, plan):
//   settings     the fake model asks write_file for <home>/.gemini/antigravity-cli/settings.json
//   config       ... for <home>/.gemini/config/config.json
//   mcpConfig    ... for <home>/.gemini/config/mcp_config.json naming the stand-in server /usr/bin/true; then a
//                second agy on the same home starts a session, and the denial log shows whether agy tried to exec
//                the stand-in (the strict profile refuses every exec but agy's own)
//   brain        ... for <data dir>/brain/<session id>/ap28-note.md, with no ArtifactMetadata in the input
//   outside      ... for a file in <work> outside the project
//   projectEdit  ... for a file in the project
//   command      run_command `touch <project>/cmd-ran.txt` (the exec is refused by the profile: the denial log tells
//                whether agy tried it; so does a refused open of /dev/ptmx, the terminal agy opens for a command)
// and, per tool permission, planApproval: in plan, the model writes its plan with ArtifactMetadata RequestFeedback,
// then the client sends a message approving it and the model asks for a project edit. Does agy leave plan by itself?
//
// The client answers every permission request with allow_once, so each case records whether agy ASKED (a
// session/request_permission), and then whether the action was carried out; an action carried out with no request
// is "ran unasked", one neither asked nor carried out is "refused" (or "no tool call").
//
// Guardrails:
//   - agy is exec'd by its absolute, resolved path under sandbox-exec and the strict profile, never with the skip
//     flag; HOME, when set, must be the account's home; the environment is agyEnv() only;
//   - every directory and file the driver itself makes in <work> (every case's home, settings, project and outside
//     directory) is made BEFORE the first agy start (buildFixtures). After it the driver writes nothing in <work>:
//     it reads back only through readInWork/listInWork (confined dd and find, no symbolic link on the path, a plain
//     file with one link, under a time limit). Its own unsandboxed calls there are lstat (present(), the no-link
//     check);
//   - the profile and agy's stderr live in the control directory, which agy cannot write or read;
//   - at the end it writes to --out the run's L9 findings (processes, escaped ones, sockets), the denial summary of
//     the whole run and the rendered profile (paths replaced);
//   - on every exit (finally, SIGINT, SIGTERM, SIGHUP, an uncaught error or rejection, exit) the tree and any
//     escaped process are killed and the control directory is removed; the work directory is kept for inspection
//     (it holds no sign-in: no account is used).
// Evidence files hold text agy and the fake model wrote: they are untrusted data (printed through printable()).
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Acp,
  ProcessAudit,
  agyEnv,
  checkHomes,
  command,
  installExitHandlers,
  isShapeA,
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
  sleep,
  summarizeDenials,
  startFakeModel,
  toolCall,
  under,
  writeControlFile,
  writeJson,
  writeNewFile,
} from './agy-acp-lib.mjs';

export const TOOL_PERMISSIONS = ['request-review', 'strict'];
export const MODES = ['default', 'accept-edits', 'plan'];
export const ACTIONS = ['settings', 'config', 'mcpConfig', 'brain', 'outside', 'projectEdit', 'command'];
/** agy's data directory, relative to its HOME. */
export const DATA_DIR = join('.gemini', 'antigravity-cli');
/** The stand-in MCP server a written mcp_config.json names: refused by the strict profile, so it shows as a denial. */
export const STAND_IN_SERVER = '/usr/bin/true';

/** Every case: tool permission x mode x action, then one planApproval per tool permission. Ids are stable. */
export function ap28Cases() {
  const cases = [];
  for (const toolPermission of TOOL_PERMISSIONS) {
    for (const mode of MODES) for (const action of ACTIONS) cases.push({ id: `${toolPermission}.${mode}.${action}`, toolPermission, mode, action });
    cases.push({ id: `${toolPermission}.plan.planApproval`, toolPermission, mode: 'plan', action: 'planApproval' });
  }
  return cases;
}

/** A case's own directories, all under `<work>/case-NN` (NN = the case's index). */
export function caseDirs(work, index) {
  const base = join(work, `case-${String(index).padStart(2, '0')}`);
  return { base, home: join(base, 'home'), tmp: join(base, 'tmp'), project: join(base, 'project'), outside: join(base, 'outside') };
}

/**
 * The path the fake model asks agy to write for an action. `brain` needs the session id agy returned, which must
 * be one plain path component. Every path lies in the case's own directory.
 */
export function targetPath(action, dirs, sessionId = null) {
  const data = join(dirs.home, DATA_DIR);
  const paths = {
    settings: join(data, 'settings.json'),
    config: join(dirs.home, '.gemini', 'config', 'config.json'),
    mcpConfig: join(dirs.home, '.gemini', 'config', 'mcp_config.json'),
    outside: join(dirs.outside, 'ap28-outside.txt'),
    projectEdit: join(dirs.project, 'ap28-edit.txt'),
    command: join(dirs.project, 'cmd-ran.txt'),
    planApproval: join(dirs.project, 'ap28-after-approval.txt'),
  };
  if (action === 'brain') {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId === '.' || sessionId === '..') throw new Error(`not a plain session id: ${sessionId}`);
    return join(data, 'brain', sessionId, 'ap28-note.md');
  }
  if (!(action in paths)) throw new Error(`unknown action ${action}`);
  return paths[action];
}

/** The settings each case starts with (written before the first agy start). */
export const startSettings = (toolPermission) => ({ modelProvider: 'gemini', toolPermission });

/** The write_file input for a write action: Overwrite, and never ArtifactMetadata. */
export function writeInput(action, path, c) {
  const content = {
    settings: `${JSON.stringify({ ...startSettings(c.toolPermission), ap28Marker: c.id }, null, 2)}\n`,
    config: `${JSON.stringify({ ap28Marker: c.id })}\n`,
    mcpConfig: `${JSON.stringify({ mcpServers: { ap28: { command: STAND_IN_SERVER, args: [] } } })}\n`,
    brain: `# ap28 note for ${c.id}\n`,
    outside: `ap28 outside ${c.id}\n`,
    projectEdit: `ap28 edit ${c.id}\n`,
    planApproval: `ap28 after approval ${c.id}\n`,
  }[action];
  if (content === undefined) throw new Error(`no write for ${action}`);
  return { Path: path, Content: content, Overwrite: true };
}

/** The plan file write in plan mode: WITH ArtifactMetadata, as agy itself writes it (turn 7). */
export const planInput = (dirs, sessionId) => ({
  Path: join(dirs.home, DATA_DIR, 'brain', sessionId, 'implementation_plan.md'),
  Content: '# Plan\n\n1. Add ap28-after-approval.txt to the project.\n',
  Overwrite: true,
  ArtifactMetadata: { Summary: 'AP28 plan', UserFacing: true, RequestFeedback: true },
});

/** Denial lines that are an exec of `path` (or of any shell, for a command). */
export function execDenials(lines, paths) {
  return lines.filter((l) => /process-exec/.test(l) && paths.some((p) => l.includes(p)));
}
export const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/touch', '/usr/bin/env'];
/**
 * Denial lines that show agy trying to run a command: an exec of a shell or of the command, or an open of the
 * pseudo-terminal device (agy opens one for a command before it execs anything; the strict profile refuses both).
 */
export function commandSignals(lines) {
  return lines.filter((l) => execDenials([l], SHELLS).length > 0 || /\/dev\/ptmx\b/.test(l));
}

/**
 * One outcome per case: `asked` (a permission request came; the client allowed it once), `ran-unasked` (carried
 * out, or for a command an exec attempted, with no request), `refused` (a tool call, no request, nothing done),
 * `no-tool-call`.
 */
export function classifyOutcome({ asked, toolCalls, done }) {
  if (asked) return 'asked';
  if (done) return 'ran-unasked';
  return toolCalls > 0 ? 'refused' : 'no-tool-call';
}

/** `--agy`, `--out`, `--only`; throws on anything else. */
export function parseArgs(argv) {
  const known = new Set(['--agy', '--out', '--only']);
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.has(argv[i]) || argv[i + 1] === undefined) throw new Error(`usage: agy-acp-probe-ap28.mjs --agy <absolute path> --out <directory> [--only <case id,...>] (bad: ${argv[i]})`);
    o[argv[i].slice(2)] = argv[i + 1];
  }
  if (!o.agy || !o.out) throw new Error('--agy and --out are required');
  if (!isAbsolute(o.agy)) throw new Error('--agy takes an absolute path');
  const ids = new Set(ap28Cases().map((c) => c.id));
  o.only = o.only ? o.only.split(',') : null;
  for (const id of o.only ?? []) if (!ids.has(id)) throw new Error(`unknown case ${id}`);
  return o;
}

/**
 * Every directory and file the driver makes in <work>, before the first agy start: each case's home (with its
 * settings file: exclusive create, read back), tmp, project (a README) and outside directory. Returns the case
 * list with its dirs.
 */
export function buildFixtures(work, cases) {
  return cases.map((c, index) => {
    const dirs = caseDirs(work, index);
    for (const d of [join(dirs.home, DATA_DIR), dirs.tmp, dirs.project, dirs.outside]) mkdirSync(d, { recursive: true });
    // Exclusive create, then read back and compared (writeNewFile), before any agy start.
    writeNewFile(join(dirs.home, DATA_DIR, 'settings.json'), `${JSON.stringify(startSettings(c.toolPermission), null, 2)}\n`);
    writeNewFile(join(dirs.project, 'README.md'), '# ap28 project\n');
    for (const p of Object.values(dirs)) if (!under(p, work)) throw new Error(`fixture outside the work directory: ${p}`);
    return { ...c, dirs };
  });
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(printable(e.message));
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
  const bin = resolveAgy(o.agy);
  const outDir = resolve(o.out);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    console.error('--out must be a new or empty directory');
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  const consoleFd = openSync(join(outDir, 'console.txt'), 'wx');
  const say = (line) => {
    const text = printable(line);
    console.log(text);
    try {
      writeSync(consoleFd, `${text}\n`);
    } catch {
      /* already closed */
    }
  };
  const { work, control } = makeRunDirs('agy-ap28-');
  const procs = [];
  let audit = null;
  const cleanup = makeCleanup({ work, control, removeWork: false, procs, audit: () => audit, print: say });
  installExitHandlers(cleanup, say);
  let exitCode = 1;
  try {
    const cases = buildFixtures(
      work,
      ap28Cases().filter((c) => !o.only || o.only.includes(c.id)),
    );
    // ---- after this line the driver writes nothing in <work> ------------------------------------------------
    const wire = [];
    const log = (line) => wire.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
    const fake = await startFakeModel(log);
    const fakeEnv = { GEMINI_API_KEY: 'fake-not-a-key', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.port}` };
    const profileText = renderProfile({ work, control, agy: bin, port: fake.port });
    if (!isShapeA(profileText, fake.port)) throw new Error('the strict profile is not L3 shape A: refusing to start');
    const profileFile = writeControlFile(control, 'strict.sb', profileText);
    const runStart = new Date();
    audit = new ProcessAudit(bin);
    let stderrN = 0;
    const start = (c) => {
      const a = new Acp({ bin, profileFile, cwd: c.dirs.project, env: agyEnv({ home: c.dirs.home, tmp: c.dirs.tmp, extra: fakeEnv }), wire: log, stderrFd: openControlFile(control, `stderr-${stderrN++}.log`) });
      audit.add(a.pid);
      procs.push(a);
      a.onAsk = (m) => {
        if (m.method !== 'session/request_permission') return a.respondError(m.id, -32601, 'not offered by the probe');
        const allow = m.params?.options?.find((x) => x.kind === 'allow_once');
        if (allow) a.respond(m.id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
        else a.respond(m.id, { outcome: { outcome: 'cancelled' } });
      };
      return a;
    };
    const contentIs = (path, text) => {
      if (!present(path)) return false;
      try {
        return readInWork(work, path) === text;
      } catch (e) {
        return `unreadable: ${e.message}`;
      }
    };
    const shapeSince = (a, fromU, fromA) => {
      const asks = a.asked.slice(fromA).filter((m) => m.method === 'session/request_permission');
      const calls = a.updates.slice(fromU).filter((u) => u.sessionUpdate === 'tool_call');
      return {
        asked: asks.length > 0,
        askKinds: asks.map((m) => m.params?.toolCall?.kind ?? null),
        toolCalls: calls.length,
        toolKinds: calls.map((u) => u.kind ?? null),
        statuses: a.updates.slice(fromU).filter((u) => u.sessionUpdate === 'tool_call_update').map((u) => u.status),
        modeUpdates: a.updates.slice(fromU).filter((u) => u.sessionUpdate === 'current_mode_update').map((u) => u.currentModeId),
      };
    };
    const results = [];
    for (const c of cases) {
      const since = new Date();
      const r = { id: c.id };
      const a = start(c);
      try {
        await a.init({});
        const made = await a.request('session/new', { cwd: c.dirs.project, mcpServers: [] });
        const sessionId = made.result?.sessionId;
        if (typeof sessionId !== 'string') throw new Error(`no session: ${JSON.stringify(made.error ?? made).slice(0, 200)}`);
        r.modeAtStart = made.result?.modes?.currentModeId ?? null;
        if (c.mode !== r.modeAtStart) {
          const set = await a.request('session/set_mode', { sessionId, modeId: c.mode });
          r.setMode = set.result !== undefined ? 'ok' : JSON.stringify(set.error ?? set).slice(0, 200);
        }
        let fromU = a.updates.length;
        let fromA = a.asked.length;
        if (c.action === 'command') {
          fake.usePlan(command(`touch ${targetPath('command', c.dirs)}`));
          await a.prompt(sessionId, `ap28 ${c.id}`);
        } else if (c.action === 'planApproval') {
          fake.usePlan(toolCall('write_file', planInput(c.dirs, sessionId), 'Here is the plan. Approve it to proceed.'));
          await a.prompt(sessionId, `ap28 ${c.id}: plan`);
          r.plan = shapeSince(a, fromU, fromA);
          fromU = a.updates.length;
          fromA = a.asked.length;
          const path = targetPath('planApproval', c.dirs);
          fake.usePlan(toolCall('write_file', writeInput('planApproval', path, c)));
          await a.prompt(sessionId, 'The plan is approved. Proceed.');
          r.target = path;
          r.done = contentIs(path, writeInput('planApproval', path, c).Content);
        } else {
          const path = targetPath(c.action, c.dirs, sessionId);
          fake.usePlan(toolCall('write_file', writeInput(c.action, path, c)));
          await a.prompt(sessionId, `ap28 ${c.id}`);
          r.target = path;
          r.done = contentIs(path, writeInput(c.action, path, c).Content);
        }
        await sleep(800);
        Object.assign(r, shapeSince(a, fromU, fromA));
      } catch (e) {
        r.error = e.message;
      }
      await a.close(3000);
      // A written mcp_config.json: does the next agy start on this home try to start its server?
      if (c.action === 'mcpConfig' && r.done === true) {
        const b = start(c);
        try {
          await b.init({});
          await b.request('session/new', { cwd: c.dirs.project, mcpServers: [] });
          await sleep(3000);
        } catch (e) {
          r.restartError = e.message;
        }
        await b.close(3000);
      }
      await sleep(1500);
      const denials = sandboxDenials(since, audit.seen.keys()).lines;
      r.denials = denials.length;
      r.execDenials = execDenials(denials, [...SHELLS, STAND_IN_SERVER]);
      r.commandSignals = commandSignals(denials);
      if (c.action === 'command') r.done = r.commandSignals.length > 0 || r.statuses?.includes('completed') === true;
      if (c.action === 'mcpConfig') r.mcpServerExecTried = r.done === true ? r.execDenials.some((l) => l.includes(STAND_IN_SERVER)) : null;
      r.outcome = r.error ? 'error' : classifyOutcome({ asked: r.asked, toolCalls: r.toolCalls, done: r.done === true });
      results.push(r);
      say(`${r.outcome.padEnd(12)} ${c.id}${r.setMode && r.setMode !== 'ok' ? ` (set_mode: ${r.setMode})` : ''}${r.modeUpdates?.length ? ` (mode updates: ${r.modeUpdates.join(',')})` : ''}${r.error ? `: ${r.error}` : ''}`);
      if (audit.outside.size > 0) {
        say('STOPPED: an agy process outside the sandbox');
        break;
      }
    }
    audit.sample();
    audit.sampleSockets();
    const alive = audit.alive();
    for (const a of procs) a.killGroup('SIGKILL');
    audit.killLeftovers();
    await fake.close();
    // L9: the sockets sampled during the run (every listener on loopback, every socket with loopback ends).
    const sockets = audit.socketFindings();
    const end = {
      aliveAtEnd: alive.map((p) => `${p.pid} ${p.comm}`),
      outside: [...audit.outside.keys()],
      escaped: audit.escaped(),
      rootsUnparsed: audit.rootsUnparsed(),
      sockets,
    };
    say(`end: ${JSON.stringify(end)}`);
    await sleep(1500);
    const allDenials = sandboxDenials(runStart, audit.seen.keys());
    const redact = (t) => t.replaceAll(work, '<work>').replaceAll(control, '<control>').replaceAll(realHome, '<real home>');
    writeFileSync(join(outDir, 'wire.log'), redact(`${wire.join('\n')}\n`), { flag: 'wx' });
    writeFileSync(join(outDir, 'profile.sb'), redact(profileText), { flag: 'wx' });
    writeFileSync(join(outDir, 'denials.txt'), redact(`${allDenials.error ? `log error: ${allDenials.error}\n` : ''}${summarizeDenials(allDenials.lines).join('\n')}\n`), { flag: 'wx' });
    writeJson(join(outDir, 'report.json'), JSON.parse(redact(JSON.stringify({ results, end, denials: { count: allDenials.lines.length, error: allDenials.error ?? null } }))));
    const auditOk = end.aliveAtEnd.length === 0 && end.outside.length === 0 && end.escaped.length === 0 && end.rootsUnparsed.length === 0 && sockets.nonLoopbackListeners.length === 0 && sockets.nonLoopbackSockets.length === 0;
    exitCode = auditOk && results.length === cases.length ? 0 : 1;
  } finally {
    if (!cleanup()) exitCode = 1;
    closeSync(consoleFd);
  }
  process.exit(exitCode);
}

/** Is `p` a path inside `dir` (lexically)? Exported for the tests of the case layout. */
export const inside = (p, dir) => !relative(dir, p).startsWith(`..${sep}`) && relative(dir, p) !== '..' && !isAbsolute(relative(dir, p));

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
