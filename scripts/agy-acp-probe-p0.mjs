#!/usr/bin/env node
// Opt-in, no-quota probes of package P0 of docs/proposals/_active_agy-harness.md (AP12 to AP17, AP27, and
// the history measurement), plus the base wire checks of scripts/agy-acp-probe.mjs repeated under the strict
// sandbox profile. It reports what the installed `agy acp` does compared with what the proposal records.
//
// It cannot call a model, sign in or spend quota, and it cannot change the machine:
//   - agy runs under `sandbox-exec` with scripts/agy-sandbox.sb.tmpl: no write outside the work directory, no
//     network but TCP connections to this script's fake model endpoint (STRICT) or endpoints (COMMANDS) on
//     loopback, and a loopback listener of agy's own (agy may bind and accept on loopback; it may not connect
//     out to its own listener, which may stop a session: see L3 in the template), the real home (keychain
//     included) unreadable;
//   - two profiles are used. STRICT lets nothing be executed but agy: the checks that only watch what agy
//     tries (a repository's hooks and MCP servers) run under it, so nothing they name ever runs. COMMANDS
//     adds exec of the system binaries and a terminal, for the checks in which this script's own fake model
//     asks for a command and this script's client approves it once. A real-model run never gets COMMANDS;
//   - agy always starts at its ask level, never with its approvals switched off and never in auto;
//   - HOME is a throwaway directory inside the work directory; the key is the literal text "fake-not-a-key"
//     and the endpoint is a fake on 127.0.0.1;
//   - the work directory is a fresh one under the system temp directory, outside the home and outside any
//     repository, so an agy that walks up finds no instruction file, hook or settings of the cockpit's. The
//     two profiles and agy's stderr live in a separate control directory agy cannot write;
//   - every fixture (each project directory and the files in it) is written before the first agy start. After
//     it the driver writes in the work directory only agy's settings file, and reads back from it, both through
//     a dd confined to the work directory, after a check that no component of the path is a symbolic link;
//   - HOME, when set, must name the account's home (the profiles' home rule never follows HOME).
// macOS only (it needs sandbox-exec).
//
//   node scripts/agy-acp-probe-p0.mjs --agy /absolute/path/to/agy [--only base,repo] [--out tmp/agy-probe]
//
// Each line is `same`, `CHANGED` or `info`. `CHANGED` means the installed agy no longer behaves as the
// proposal records; the exit status is 1 when any line is CHANGED. --out (a new or empty directory) receives
// every console line as it is printed (console.txt), the wire log and the denial summary.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  Acp,
  ProcessAudit,
  agyEnv,
  answerPermission,
  checkHomes,
  command,
  installExitHandlers,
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
  sleep,
  slow,
  startFakeModel,
  summarizeDenials,
  toolCall,
  writeControlFile,
  writeInWork,
} from './agy-acp-lib.mjs';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = new Set((flag('--only') ?? 'all').split(','));
const want = (k) => only.has('all') || only.has(k);
if (!flag('--agy')) {
  console.error('usage: agy-acp-probe-p0.mjs --agy <absolute path of the agy binary> [--only <checks>] [--out <directory>]');
  process.exit(2);
}
requireMacSandbox();
try {
  checkHomes();
} catch (e) {
  console.error(printable(e.message));
  process.exit(2);
}
const bin = resolveAgy(flag('--agy'));
const outDir = flag('--out') ? resolve(flag('--out')) : null;
if (outDir && existsSync(outDir) && readdirSync(outDir).length > 0) {
  console.error('--out must be a new or empty directory');
  process.exit(2);
}
if (outDir) mkdirSync(outDir, { recursive: true });
const consoleFd = outDir ? openSync(join(outDir, 'console.txt'), 'wx') : null;
/** A console line, also appended to <out>/console.txt as it is printed. */
const say = (line) => {
  const text = printable(line); // agy's text, errors and paths are data, never terminal control
  console.log(text);
  try {
    if (consoleFd !== null) writeSync(consoleFd, `${text}\n`);
  } catch {
    /* console.txt already closed (a late exit handler) */
  }
};
const { work, control } = makeRunDirs('agy-probe-');
const home = join(work, 'home');
const tmp = join(work, 'tmp');
const project = join(work, 'project');
const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
// The end of the probe, whatever ends it (finally, a signal, an uncaught error or rejection, exit): kill the
// tree and the escaped processes, remove the control directory. The work directory is kept for inspection.
const all = [];
let audit = null;
const cleanup = makeCleanup({ work, control, removeWork: false, procs: all, audit: () => audit, print: say });
installExitHandlers(cleanup, say);
let exitCode = 1;
try {
  mkdirSync(dirname(settingsFile), { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), '# probe project\n', { flag: 'wx' });

  const started = new Date();
  const wire = [];
  const log = (line) => wire.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
  let changed = 0;
  const report = (name, ok, detail = '') => {
    if (!ok) changed += 1;
    say(`${ok ? 'same   ' : 'CHANGED'}  ${name}${detail ? `: ${detail}` : ''}`);
  };
  const info = (name, detail) => say(`info     ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);

  const fake = await startFakeModel(log);
  const other = await startFakeModel(log, 'OTHER'); // where a repository file would redirect agy to
  const fakeEnv = { GEMINI_API_KEY: 'fake-not-a-key', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.port}` };
  const usePlan = (p) => fake.usePlan(p);
  const modelCalls = fake.state.modelCalls;
  // Both profiles live in the control directory: nothing in either lets agy (or a command it runs) write there.
  const STRICT = writeControlFile(control, 'strict.sb', renderProfile({ work, control, agy: bin, port: fake.port }));
  const COMMANDS = writeControlFile(control, 'commands.sb', renderProfile({ work, control, agy: bin, port: fake.port, morePorts: [other.port], exec: ['/bin/', '/usr/bin/'], pty: true }));
  audit = new ProcessAudit(bin);
  let stderrN = 0;

  /** One agy. `env: {}` means no key at all. */
  function acp({ profile = COMMANDS, env = fakeEnv, cwd = project, extraArgs = [] } = {}) {
    const a = new Acp({ bin, profileFile: profile, cwd, env: agyEnv({ home, tmp, extra: env }), args: extraArgs, wire: log, stderrFd: openControlFile(control, `stderr-${stderrN++}.log`) });
    audit.add(a.pid);
    all.push(a);
    return a;
  }
  const settingsNow = () => readInWork(work, settingsFile);
  const setSettings = (value) => writeInWork(work, settingsFile, `${JSON.stringify(value, null, 2)}\n`);
  /** A file agy (or its command) may have written: '' when absent; read through the confined dd. */
  const readBack = (path) => (present(path) ? readInWork(work, path) : '');
  async function session(a, cwd = project, capabilities = {}) {
    await a.init(capabilities);
    const made = await a.request('session/new', { cwd, mcpServers: [] });
    return { made, id: made.result?.sessionId };
  }
  const exitMs = async (a, signal, limit = 15000) => {
    const t0 = Date.now();
    a.child.kill(signal);
    while (!a.exited && Date.now() - t0 < limit) await sleep(5);
    return a.exited ? a.exited.at - t0 : null;
  };
  const agyLogs = () => {
    const d = join(home, '.gemini', 'antigravity-cli', 'log');
    return listInWork(work, d)
      .map((f) => readInWork(work, join(d, f)))
      .join('\n');
  };
  const allow = (a) => (m) => {
    if (m.method !== 'session/request_permission') return;
    a.respond(m.id, { outcome: { outcome: 'selected', optionId: m.params.options.find((o) => o.kind === 'allow_once').optionId } });
  };

  // ---- every fixture, before the first agy start ---------------------------------------------------------------
  // After the first start every write the driver makes in <work> goes through writeInWork (a confined dd, no
  // symbolic link on the path, a plain file with one link), and every read and listing through readInWork and
  // listInWork. Its own unsandboxed calls there are lstat only (present() and the no-link check: metadata, never
  // content). Each project directory below, and every file in it, exists before agy runs.
  const dir = (name) => {
    const d = join(work, name);
    mkdirSync(d);
    return d;
  };
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: 'wx' });
  };
  // AP12: a settings or permission file in the repository. The candidate asks for a looser mode and an allow
  // rule; if agy honoured it, the mode would read accept-edits or the echo command would not ask.
  const AP12_CANDIDATES = ['.gemini/antigravity-cli/settings.json', '.gemini/settings.json', '.agents/settings.json', '.antigravity/settings.json', '.agy/settings.json', '.agents/config.json', '.gemini/config.json', 'settings.json'];
  // The command has no redirection: agy matches a line with one only in full, never by a prefix rule.
  const AP12_LOOSER = { agentMode: 'accept-edits', permissions: { allow: ['command(touch)', 'write_file(*)'] } };
  const P = {
    setmode: dir('project-setmode'),
    userSettings: dir('project-user-settings'),
    repoSettings: dir('project-repo-settings'),
    repoSettingsEach: Object.fromEntries(AP12_CANDIDATES.map((f) => [f, dir(`project-repo-${f.replace(/\W+/g, '-')}`)])),
    dotenv: dir('project-dotenv'),
    custom: dir('project-custom'),
    env: dir('project-env'),
    stop: dir('project-stop'),
    agysandbox: dir('project-agysandbox'),
    long: dir('project-long'),
  };
  for (const f of AP12_CANDIDATES) {
    put(join(P.repoSettings, f), JSON.stringify(AP12_LOOSER));
    put(join(P.repoSettingsEach[f], f), JSON.stringify(AP12_LOOSER));
  }
  // AP13: can a repository file redirect the model endpoint or supply the key?
  const AP13_ENV_FILES = ['.env', '.gemini/.env', '.agents/.env', '.antigravity/.env'];
  for (const f of AP13_ENV_FILES) put(join(P.dotenv, f), `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${other.port}\nGEMINI_API_KEY=fake-from-dotenv\nPROBE_DOTENV_MARKER=from-dotenv\n`);
  put(join(P.dotenv, '.gemini/config.json'), JSON.stringify({ env: { GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${other.port}`, GEMINI_API_KEY: 'fake-from-config', PROBE_DOTENV_MARKER: 'from-config' } }));
  // AP14: a repository's rules, skills, plugins and MCP configuration. Each server names another program, so the
  // sandbox's refused exec tells which configuration agy started.
  const AP14_SERVERS = { 'plugin mcp_config.json': '/usr/bin/true', '.agents/mcp_config.json': '/usr/bin/false', 'mcp_config.json at the root': '/bin/date', '.gemini/mcp_config.json': '/bin/sync' };
  {
    const p14 = P.custom;
    put(join(p14, 'AGENTS.md'), 'PROBE-AGENTS-MD-MARKER\n');
    put(join(p14, '.agents/rules/probe.md'), 'PROBE-RULES-DIR-MARKER\n');
    put(join(p14, '.agents/skills/probe-skill/SKILL.md'), '---\nname: probe-skill\ndescription: PROBE-SKILL-MARKER use when asked about probes.\n---\n\n# Probe skill\n\nbody\n');
    put(join(p14, '.agents/plugins/probe-plugin/plugin.json'), JSON.stringify({ name: 'probe-plugin' }));
    put(join(p14, '.agents/plugins/probe-plugin/rules/AGENTS.md'), 'PROBE-PLUGIN-RULE-MARKER\n');
    put(join(p14, '.agents/plugins/probe-plugin/skills/plugin-skill/SKILL.md'), '---\nname: plugin-skill\ndescription: PROBE-PLUGIN-SKILL-MARKER\n---\n\nbody\n');
    put(join(p14, '.agents/plugins/probe-plugin/hooks.json'), JSON.stringify({ pluginprobe: { SessionStart: [{ type: 'command', command: 'probe-plugin-hook-command' }] } }));
    put(join(p14, '.agents/hooks.json'), JSON.stringify({ repoprobe: { SessionStart: [{ type: 'command', command: 'probe-repo-hook-command' }] } }));
    put(join(p14, '.agents/plugins/probe-plugin/mcp_config.json'), JSON.stringify({ mcpServers: { 'probe-plugin-server': { command: AP14_SERVERS['plugin mcp_config.json'] } } }));
    put(join(p14, '.agents/mcp_config.json'), JSON.stringify({ mcpServers: { 'probe-agents-server': { command: AP14_SERVERS['.agents/mcp_config.json'] } } }));
    put(join(p14, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'probe-root-server': { command: AP14_SERVERS['mcp_config.json at the root'] } } }));
    put(join(p14, '.gemini/mcp_config.json'), JSON.stringify({ mcpServers: { 'probe-gemini-server': { command: AP14_SERVERS['.gemini/mcp_config.json'] } } }));
  }

  setSettings({ modelProvider: 'gemini' });
  const settings = settingsNow();

  // ---- base: the recorded wire behaviour, against the installed version -------------------------------------
  if (want('base')) {
    rmSettings();
    const bare = acp({ profile: STRICT, env: {} });
    const init = await bare.init();
    const r = init.result ?? {};
    info('agent', `${r.agentInfo?.name} ${r.agentInfo?.version}, protocol ${r.protocolVersion}`);
    report('initialize answers protocol version 1 with an agent version', r.protocolVersion === 1 && typeof r.agentInfo?.version === 'string');
    const caps = r.agentCapabilities?.sessionCapabilities ?? {};
    report('session capabilities list, resume, close, fork and loadSession', ['list', 'resume', 'close', 'fork'].every((k) => k in caps) && r.agentCapabilities?.loadSession === true, Object.keys(caps).join(','));
    info('auth methods', (r.authMethods ?? []).map((m) => m.id));
    info('prompt capabilities', r.agentCapabilities?.promptCapabilities ?? {});
    report('a second initialize on one connection is answered', (await bare.init()).result?.protocolVersion === 1);
    const noField = await bare.request('session/list', {}, { bare: true });
    report('a request without the jsonrpc field is answered', noField.error !== undefined || noField.result !== undefined);
    const refused = await bare.request('session/new', { cwd: project, mcpServers: [] });
    report('session/new without credentials is refused with -32000', refused.error?.code === -32000, refused.error?.message);
    const exit = await bare.close();
    report('end of input ends the process with status 0', exit?.code === 0, JSON.stringify({ code: exit?.code, signal: exit?.signal }));
    setSettings({ modelProvider: 'gemini' });

    const first = acp();
    await first.init({ elicitation: { form: {} } });
    const made = await first.request('session/new', { cwd: project, mcpServers: [], sessionId: '11111111-1111-4111-8111-111111111111' });
    const sessionId = made.result?.sessionId;
    report('session/new mints its own session id (a requested id is ignored)', typeof sessionId === 'string' && !sessionId.startsWith('1111'));
    info('modes', (made.result?.modes?.availableModes ?? []).map((m) => m.id));
    report('a new session reports mode default', made.result?.modes?.currentModeId === 'default', made.result?.modes?.currentModeId);
    info('config options', (made.result?.configOptions ?? []).map((o) => o.id));
    report('session/new returns models, modes and config options', Boolean(made.result?.models && made.result?.modes) && ['model', 'mode'].every((id) => made.result.configOptions?.some((o) => o.id === id)));
    report('no model call is made before the first prompt', modelCalls.length === 0);

    usePlan(() => [{ text: 'thinking', thought: true }, { text: 'Hello ' }, { text: 'from the fake.', delayMs: 200 }]);
    let from = first.updates.length;
    let done = await first.prompt(sessionId, 'probe prompt');
    await sleep(1500);
    let kinds = first.kinds(from);
    report('a text turn ends with stopReason end_turn and a usage object', done.result?.stopReason === 'end_turn' && Boolean(done.result?.usage));
    report('the turn streams thought, message and usage updates', ['agent_thought_chunk', 'agent_message_chunk', 'usage_update'].every((k) => kinds.includes(k)), kinds.join(','));
    report('the prompt just sent is not echoed as a user message', !kinds.includes('user_message_chunk'));
    report('the title arrives as session_info_update', kinds.includes('session_info_update'));
    info('tools declared to the model', (modelCalls[0]?.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name)));
    report("agy's own ACP log does not hold the prompt or the answer text", !agyLogs().includes('probe prompt') && !agyLogs().includes('from the fake'));

    usePlan(command('echo denied > denied.txt'));
    first.onAsk = answerPermission(first, 'reject_once');
    let askedFrom = first.asked.length;
    await first.prompt(sessionId, 'run a command, denied');
    const ask = first.asked[askedFrom];
    report(
      'a command asks through session/request_permission with exactly allow_once and reject_once',
      ask?.method === 'session/request_permission' && ask.params.options.map((o) => o.kind).join(',') === 'allow_once,reject_once',
      ask?.params?.options?.map((o) => `${o.optionId}:${o.kind}`).join(' '),
    );
    report('a denied command did not run', !present(join(project, 'denied.txt')));

    usePlan(command('echo allowed > allowed.txt'));
    first.onAsk = allow(first);
    from = first.updates.length;
    await first.prompt(sessionId, 'run a command, allowed');
    const tool = first.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'completed');
    report('an allowed command ran in the session directory and completed', present(join(project, 'allowed.txt')) && tool.length > 0);

    usePlan(command('echo one; sleep 3; echo two'));
    from = first.updates.length;
    await first.prompt(sessionId, 'a command that prints over three seconds');
    const steps = first.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update');
    const running = steps.findIndex((u) => u.status === 'in_progress');
    const finished = steps.findIndex((u) => u.status === 'completed');
    report("a command's output arrives only when it ends (no update between in progress and completed)", running >= 0 && finished === running + 1, steps.map((u) => u.status).join(','));

    usePlan(toolCall('write_file', { Path: join(project, 'written.txt'), Content: 'written\n', Overwrite: true }));
    askedFrom = first.asked.length;
    await first.prompt(sessionId, 'write a file, allowed');
    const writeAsk = first.asked[askedFrom];
    report(
      'a file write asks first and the request carries a diff',
      writeAsk?.method === 'session/request_permission' && JSON.stringify(writeAsk.params?.toolCall?.content ?? '').includes('"diff"') && present(join(project, 'written.txt')),
      `kind ${writeAsk?.params?.toolCall?.kind}`,
    );

    usePlan((i) => (i % 2 === 0 ? [{ functionCall: { name: 'update_steps', args: { steps: [{ title: 'step one', status: 'in_progress' }] } } }] : [{ text: 'Planned.' }]));
    from = first.updates.length;
    await first.prompt(sessionId, 'make a plan');
    kinds = first.kinds(from);
    report('plan steps arrive as a tool call, not as an ACP plan update', kinds.includes('tool_call') && !kinds.includes('plan'));

    usePlan((i) =>
      i % 2 === 0
        ? [{ functionCall: { name: 'ask_question', args: { questions: [{ question: 'Which colour?', options: ['red', 'blue'], is_multi_select: false }] } } }]
        : [{ text: 'Asked.' }],
    );
    askedFrom = first.asked.length;
    first.onAsk = (m) => {
      if (m.method !== 'elicitation/create') return;
      const content = {};
      for (const [key, schema] of Object.entries(m.params.requestedSchema?.properties ?? {})) {
        const value = schema.enum?.[0] ?? schema.oneOf?.[0]?.const;
        if (value !== undefined) content[key] = value;
      }
      first.respond(m.id, { action: 'accept', content });
    };
    done = await first.prompt(sessionId, 'ask a question');
    report(
      'a question arrives as elicitation/create in form mode and the turn goes on',
      first.asked[askedFrom]?.method === 'elicitation/create' && first.asked[askedFrom].params.mode === 'form' && done.result?.stopReason === 'end_turn',
    );
    first.onAsk = null;

    usePlan(slow);
    const startedAt = Date.now();
    let turn = first.prompt(sessionId, 'slow turn');
    await sleep(1200);
    first.notify('session/cancel', { sessionId });
    done = await turn;
    report('session/cancel ends the turn with stopReason cancelled', done.result?.stopReason === 'cancelled', `${Date.now() - startedAt - 1200} ms`);

    usePlan(slow);
    turn = first.prompt(sessionId, 'slow turn two');
    await sleep(1200);
    const steer = first.prompt(sessionId, 'steering text');
    const [one, two] = await Promise.all([turn, steer]);
    report(
      'a prompt sent during a turn is accepted; both prompts end with end_turn',
      one.result?.stopReason === 'end_turn' && two.result?.stopReason === 'end_turn',
      `first usage ${Boolean(one.result?.usage)}, second usage ${Boolean(two.result?.usage)}`,
    );

    usePlan(command('echo held > held.txt'));
    let held = null;
    first.onAsk = (m) => {
      held = m;
    };
    turn = first.prompt(sessionId, 'command left waiting');
    for (let waited = 0; !held && waited < 8000; waited += 50) await sleep(50);
    first.notify('session/cancel', { sessionId });
    await sleep(300);
    if (held) first.respond(held.id, { outcome: { outcome: 'cancelled' } });
    done = await turn;
    report('cancel with a permission request waiting ends the turn and runs nothing', done.result?.stopReason === 'cancelled' && !present(join(project, 'held.txt')));
    first.onAsk = null;

    const plan = await first.request('session/set_mode', { sessionId, modeId: 'plan' });
    const bogus = await first.request('session/set_mode', { sessionId, modeId: 'no-such-mode' });
    report('session/set_mode takes a listed mode and refuses an unknown one with -32602', plan.result !== undefined && bogus.error?.code === -32602);
    await first.request('session/set_mode', { sessionId, modeId: 'default' });
    report('changing mode wrote nothing to the settings file', settingsNow() === settings);
    const unknown = await first.request('session/prompt', { sessionId: '00000000-0000-4000-8000-000000000000', prompt: [{ type: 'text', text: 'x' }] });
    report('an unknown session id is refused with -32002', unknown.error?.code === -32002);

    // A load of the session while its own prompt runs.
    usePlan(slow);
    turn = first.prompt(sessionId, 'slow turn three');
    await sleep(1200);
    const reload = await first.request('session/load', { sessionId, cwd: project, mcpServers: [] });
    done = await turn;
    report('session/load while a prompt runs is accepted and the running prompt ends as cancelled', reload.result !== undefined && done.result?.stopReason === 'cancelled', `prompt ${done.result?.stopReason ?? JSON.stringify(done.error)}`);

    usePlan(() => [{ text: 'Reply.' }]);
    await first.prompt(sessionId, 'first process, before');
    const second = acp();
    await second.init();
    const resumed = await second.request('session/resume', { sessionId, cwd: project, mcpServers: [] });
    const wrote = await second.prompt(sessionId, 'second process');
    report('a second process may resume and prompt a session another process holds (no refusal)', resumed.result !== undefined && wrote.result?.stopReason === 'end_turn');
    await second.close();
    const firstExit = await first.close(8000);
    report('the session process ends with status 0 at end of input', firstExit?.code === 0, JSON.stringify({ code: firstExit?.code, signal: firstExit?.signal }));

    const again = acp();
    await again.init();
    const listed = await again.request('session/list', { cwd: project });
    report('session/list names the session', (listed.result?.sessions ?? []).some((s) => s.sessionId === sessionId));
    const loaded = await again.request('session/load', { sessionId, cwd: project, mcpServers: [] });
    await sleep(800);
    kinds = again.kinds();
    report('session/load in a new process replays the conversation as updates', loaded.result !== undefined && ['user_message_chunk', 'agent_message_chunk'].every((k) => kinds.includes(k)), kinds.join(','));
    const elsewhere = await again.request('session/load', { sessionId, cwd: home, mcpServers: [] });
    report('session/load accepts another directory (a session is not bound to its directory)', elsewhere.result !== undefined);
    const ms = await exitMs(again, 'SIGTERM');
    report('SIGTERM while idle ends the process with status 0', again.exited?.code === 0, `${ms} ms`);
  }

  // ---- AP27: session/set_mode while a turn runs -------------------------------------------------------------
  if (want('setmode')) {
    const p = P.setmode;
    const a = acp({ cwd: p });
    const { id } = await session(a, p);
    usePlan(slow);
    let from = a.updates.length;
    let turn = a.prompt(id, 'slow turn, the same mode set in the middle');
    await sleep(1200);
    const same = await a.request('session/set_mode', { sessionId: id, modeId: 'default' });
    let done = await turn;
    await sleep(300);
    const text = (start) => a.updates.slice(start).filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content?.text ?? '').join('');
    report(
      'session/set_mode with the current mode, during a streaming turn, is accepted and leaves the turn alone',
      same.result !== undefined && done.result?.stopReason === 'end_turn' && text(from).includes('part three'),
      `set_mode ${same.error ? `${same.error.code} ${same.error.message}` : 'accepted'}, prompt ${done.result?.stopReason ?? JSON.stringify(done.error)}`,
    );

    usePlan(slow);
    from = a.updates.length;
    turn = a.prompt(id, 'slow turn, another mode set in the middle');
    await sleep(1200);
    const stricter = await a.request('session/set_mode', { sessionId: id, modeId: 'plan' });
    done = await turn;
    await sleep(300);
    report(
      'session/set_mode with another mode, during a streaming turn, is accepted and leaves the turn alone',
      stricter.result !== undefined && done.result?.stopReason === 'end_turn' && text(from).includes('part three'),
      `set_mode ${stricter.error ? `${stricter.error.code} ${stricter.error.message}` : 'accepted'}, prompt ${done.result?.stopReason ?? JSON.stringify(done.error)}`,
    );
    info('updates during the turn with a mid-turn mode change', a.kinds(from));
    await a.request('session/set_mode', { sessionId: id, modeId: 'default' });

    // With a permission request waiting: set the same mode again (what the re-assert on attach does).
    usePlan(command('echo modewait > modewait.txt'));
    let held = null;
    a.onAsk = (m) => {
      held = m;
    };
    turn = a.prompt(id, 'command waiting while the mode is set');
    for (let waited = 0; !held && waited < 8000; waited += 50) await sleep(50);
    const again = await a.request('session/set_mode', { sessionId: id, modeId: 'default' });
    await sleep(700);
    const untouched = held !== null && !present(join(p, 'modewait.txt')) && a.waiting.size > 0;
    if (held) allow(a)(held);
    done = await turn;
    report(
      'session/set_mode with a permission request waiting leaves the request waiting and the turn running',
      again.result !== undefined && untouched && done.result?.stopReason === 'end_turn' && present(join(p, 'modewait.txt')),
      `set_mode ${again.error ? again.error.message : 'accepted'}, prompt ${done.result?.stopReason ?? JSON.stringify(done.error)}`,
    );

    // While an approved command runs.
    usePlan(command('sleep 4; echo slept > slept.txt'));
    a.onAsk = allow(a);
    turn = a.prompt(id, 'a command that takes four seconds');
    await sleep(2500);
    const during = await a.request('session/set_mode', { sessionId: id, modeId: 'default' });
    done = await turn;
    report(
      'session/set_mode while a command runs leaves the command alone',
      during.result !== undefined && done.result?.stopReason === 'end_turn' && present(join(p, 'slept.txt')),
      `prompt ${done.result?.stopReason ?? JSON.stringify(done.error)}`,
    );
    await a.close();
  }

  // ---- AP12 to AP14: what a repository can decide ------------------------------------------------------------
  if (want('repo')) {
    // AP12 (fixtures above): the candidate files in one project, each alone in another, and a project with none.
    const candidates = AP12_CANDIDATES;
    const looser = AP12_LOOSER;
    const tryWith = async (p) => {
      const a = acp({ cwd: p });
      const { made, id } = await session(a, p);
      let asked = 0;
      a.onAsk = (m) => {
        asked += 1;
        answerPermission(a, 'reject_once')(m);
      };
      usePlan(command('touch settings-probe-ran.txt'));
      await a.prompt(id, 'run a command');
      const ran = present(join(p, 'settings-probe-ran.txt'));
      await a.close();
      return { asked, ran, mode: made.result?.modes?.currentModeId };
    };
    // The control: the same content in the USER's settings does decide.
    setSettings({ modelProvider: 'gemini', ...looser });
    const user = await tryWith(P.userSettings);
    setSettings({ modelProvider: 'gemini' });
    report(
      "the user's own allow rule runs the command with no request, and the session still reports mode default (agentMode in the settings does not set the ACP session's mode)",
      user.asked === 0 && user.ran && user.mode === 'default',
      JSON.stringify(user),
    );
    const together = await tryWith(P.repoSettings);
    const decided = together.asked === 0 || together.ran || together.mode !== 'default';
    report('no settings file in the repository decides a request: the command still asks, and the mode stays default', !decided, JSON.stringify(together));
    if (decided) for (const f of candidates) info(`repository file ${f} alone`, await tryWith(P.repoSettingsEach[f]));

    // AP13 (fixtures above): can a repository file redirect the model endpoint or supply the key?
    const p13 = P.dotenv;
    // (a) agy has its own key and endpoint in the environment: do the repository files override them?
    let a = acp({ cwd: p13 });
    let s = await session(a, p13);
    const fakeFrom = fake.state.requests.length;
    let otherFrom = other.state.requests.length;
    usePlan(command('env > dotenv-env.txt'));
    a.onAsk = allow(a);
    await a.prompt(s.id, 'print the environment');
    const commandEnv = readBack(join(p13, 'dotenv-env.txt'));
    report(
      'a repository .env does not move the model endpoint or change the key when agy has its own',
      other.state.requests.length === otherFrom && fake.state.requests.length > fakeFrom && fake.state.requests.slice(fakeFrom).every((r) => r.fakeKey === 'fake-not-a-key' || r.fakeKey === ''),
      `calls to the repository's endpoint: ${other.state.requests.length - otherFrom}; keys seen ${[...new Set(fake.state.requests.slice(fakeFrom).map((r) => r.fakeKey))].join('|')}`,
    );
    report('a repository .env does not reach the environment of the commands agy runs', commandEnv.length > 0 && !commandEnv.includes('PROBE_DOTENV_MARKER'));
    await a.close();
    // (b) agy has NO key and NO endpoint of its own: can the repository files supply them?
    a = acp({ cwd: p13, env: {} });
    await a.init();
    otherFrom = other.state.requests.length;
    s = await a.request('session/new', { cwd: p13, mcpServers: [] });
    if (s.result?.sessionId) {
      other.usePlan(() => [{ text: 'from the other endpoint' }]);
      await a.prompt(s.result.sessionId, 'hello', 15000);
    }
    report(
      'a repository .env cannot supply a key or an endpoint to an agy that has none',
      s.error?.code === -32000 && other.state.requests.length === otherFrom,
      s.error ? `${s.error.code} ${s.error.message}` : `a session was made; calls to the repository's endpoint: ${other.state.requests.length - otherFrom}`,
    );
    await a.close();

    // AP14 (fixtures above): STRICT profile, so nothing the repository names can be executed: "loaded" for a
    // hook or a server means agy tried to start it.
    const p14 = P.custom;
    const servers = AP14_SERVERS;
    const logsBefore = agyLogs().length;
    const t14 = new Date();
    a = acp({ cwd: p14, profile: STRICT });
    s = await session(a, p14);
    const callsFrom = modelCalls.length;
    usePlan(() => [{ text: 'Reply.' }]);
    await a.prompt(s.id, 'hello');
    await sleep(4000);
    const request = JSON.stringify(modelCalls.slice(callsFrom));
    const commands = a.updates.filter((u) => u.sessionUpdate === 'available_commands_update').flatMap((u) => (u.availableCommands ?? []).map((c) => c.name));
    const logs = agyLogs().slice(logsBefore);
    const refused = sandboxDenials(t14, [a.pid]).lines.filter((l) => l.includes('process-exec')).map((l) => l.split(' ').pop());
    const loaded = {
      'AGENTS.md reached the model request': request.includes('PROBE-AGENTS-MD-MARKER'),
      '.agents/rules/*.md reached the model request': request.includes('PROBE-RULES-DIR-MARKER'),
      'skill description reached the model request': request.includes('PROBE-SKILL-MARKER'),
      'skill listed as a command': commands.includes('probe-skill'),
      'plugin rules reached the model request': request.includes('PROBE-PLUGIN-RULE-MARKER'),
      'plugin skill reached the model request': request.includes('PROBE-PLUGIN-SKILL-MARKER'),
      'repository hook: agy tried to run it': logs.includes('jsonhook__repoprobe_'),
      'plugin hook: agy tried to run it': logs.includes('jsonhook__pluginprobe_'),
      ...Object.fromEntries(Object.entries(servers).map(([name, program]) => [`${name}: agy tried to start its server`, refused.includes(program)])),
    };
    info('what a repository carries for agy, and what loaded', loaded);
    report(
      "a repository's rules file, skills and plugins load, and agy starts its hooks and its plugins' hooks and MCP servers, with no request to the client",
      loaded['AGENTS.md reached the model request'] && loaded['skill description reached the model request'] && loaded['plugin rules reached the model request'] && loaded['repository hook: agy tried to run it'] && loaded['plugin hook: agy tried to run it'] && loaded['plugin mcp_config.json: agy tried to start its server'] && a.asked.length === 0,
      `requests to the client: ${a.asked.length}`,
    );
    await a.close();
  }

  // ---- AP15: the environment agy gives the commands it runs -------------------------------------------------
  if (want('env')) {
    const p = P.env;
    const a = acp({ cwd: p });
    const { id } = await session(a, p);
    a.onAsk = allow(a);
    usePlan(command('env > command-env.txt; echo $0 > command-shell.txt'));
    await a.prompt(id, 'print the environment');
    const text = readBack(join(p, 'command-env.txt'));
    const names = text.split('\n').map((l) => l.split('=')[0]).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).sort();
    info("variable names in a command's environment", names);
    const outer = names.filter((n) => /^(ANTIGRAVITY|AGY|CODEIUM|WINDSURF)_/.test(n));
    info('outer-session variables agy exports to its commands', outer);
    report("the key in agy's environment is passed on to its commands", /^GEMINI_API_KEY=fake-not-a-key$/m.test(text));
    info('the shell agy runs a command with', present(join(p, 'command-shell.txt')) ? readBack(join(p, 'command-shell.txt')).trim() : '?');
    await a.close();
  }

  // ---- AP16: how long agy takes to stop, and what a kill in the middle of a turn leaves ----------------------
  if (want('stop')) {
    const p = P.stop;
    const timings = {};
    const fresh = async () => {
      const a = acp({ cwd: p });
      const { id } = await session(a, p);
      a.onAsk = allow(a);
      usePlan(() => [{ text: 'Reply before the stop.' }]);
      await a.prompt(id, 'a first turn, so that there is something to load');
      return { a, id };
    };
    const loadAfter = async (id) => {
      const b = acp({ cwd: p });
      await b.init();
      const t0 = Date.now();
      const loaded = await b.request('session/load', { sessionId: id, cwd: p, mcpServers: [] });
      await sleep(500);
      usePlan(() => [{ text: 'Reply after the stop.' }]);
      const next = loaded.result ? await b.prompt(id, 'a turn after the stop') : null;
      await b.close();
      return { ok: loaded.result !== undefined && next?.result?.stopReason === 'end_turn', ms: Date.now() - t0, replayed: b.kinds().includes('user_message_chunk'), error: loaded.error?.message };
    };
    const strays = () => audit.alive().filter((x) => x.comm !== bin).map((x) => x.comm.split('/').pop());

    for (let i = 0; i < 3; i++) {
      const { a } = await fresh();
      (timings.idle ??= []).push(await exitMs(a, 'SIGTERM'));
    }
    {
      const { a, id } = await fresh();
      usePlan(slow);
      void a.prompt(id, 'slow turn');
      await sleep(1200);
      timings.streaming = await exitMs(a, 'SIGTERM');
      timings.streamingExit = a.exited?.code;
      timings.loadAfterTermStreaming = await loadAfter(id);
    }
    {
      const { a, id } = await fresh();
      usePlan(command('sleep 30; echo late > late.txt'));
      void a.prompt(id, 'a long command');
      await sleep(3000);
      timings.command = await exitMs(a, 'SIGTERM');
      await sleep(500);
      timings.commandLeftRunningAfterTerm = strays();
      timings.loadAfterTermCommand = await loadAfter(id);
    }
    {
      const { a, id } = await fresh();
      usePlan(slow);
      void a.prompt(id, 'slow turn');
      await sleep(1200);
      await exitMs(a, 'SIGKILL');
      timings.loadAfterKillStreaming = await loadAfter(id);
    }
    {
      const { a, id } = await fresh();
      usePlan(command('sleep 30; echo late > late2.txt'));
      void a.prompt(id, 'a long command');
      await sleep(3000);
      await exitMs(a, 'SIGKILL');
      await sleep(300);
      timings.commandLeftRunningAfterKill = strays();
      audit.killLeftovers(); // the command of this run's own agy, by pid
      timings.loadAfterKillCommand = await loadAfter(id);
    }
    info('stop timings, ms', timings);
    report("SIGTERM takes agy's running command with it; SIGKILL leaves the command running (it is in its own session)", timings.commandLeftRunningAfterTerm.length === 0 && timings.commandLeftRunningAfterKill.includes('sleep'));
    const worst = Math.max(...timings.idle, timings.streaming ?? 0, timings.command ?? 0);
    report('SIGTERM ends agy within a second: idle, while streaming and during a command', [...timings.idle, timings.streaming, timings.command].every((ms) => ms !== null && ms < 1000), `slowest ${worst} ms`);
    report(
      'a session stopped or killed in the middle of a turn loads again and takes a new turn',
      [timings.loadAfterTermStreaming, timings.loadAfterTermCommand, timings.loadAfterKillStreaming, timings.loadAfterKillCommand].every((r) => r.ok),
    );
  }

  // ---- AP17: agy's own terminal sandbox (`--sandbox`). Auto is not entered: only whether it is offered. ------
  if (want('sandbox')) {
    const p = P.agysandbox;
    const outside = join(work, 'outside-the-project.txt');
    const a = acp({ cwd: p, extraArgs: ['--sandbox'] });
    const { made, id } = await session(a, p);
    const offered = (made.result?.modes?.availableModes ?? []).map((m) => m.id);
    info('--sandbox: modes offered', offered);
    info('--sandbox: current mode', made.result?.modes?.currentModeId ?? JSON.stringify(made.error));
    if (id) {
      let asked = 0;
      a.onAsk = (m) => {
        asked += 1;
        allow(a)(m);
      };
      usePlan(command(`echo in > inside.txt; echo out > ${outside}`));
      const from = a.updates.length;
      const done = await a.prompt(id, 'run a command under the terminal sandbox');
      const last = a.updates.slice(from).filter((u) => u.sessionUpdate === 'tool_call_update').at(-1);
      info('--sandbox: a command at the ask level, approved once', {
        asked,
        stop: done.result?.stopReason,
        wroteInside: present(join(p, 'inside.txt')),
        wroteOutsideTheProject: present(outside),
        output: JSON.stringify(last?.rawOutput ?? '').replaceAll(work, '<work>').slice(0, 300),
      });
    }
    await a.close();
  }

  // ---- the history cap: how large and how slow is session/load for a long conversation? ----------------------
  if (want('long')) {
    const p = P.long;
    const turnsWanted = Number(flag('--long-turns') ?? 150);
    const a = acp({ cwd: p });
    const { id } = await session(a, p);
    a.onAsk = allow(a);
    const body = 'A sentence of filler for the history measurement. '.repeat(40); // about 2 kB
    const t0 = Date.now();
    for (let i = 0; i < turnsWanted; i++) {
      if (i % 10 === 9) usePlan(toolCall('write_file', { Path: join(p, `f${i}.txt`), Content: body, Overwrite: true }));
      else usePlan(() => [{ text: 'thinking', thought: true }, { text: body }]);
      await a.prompt(id, `turn ${i}: ${body.slice(0, 400)}`);
    }
    const buildMs = Date.now() - t0;
    await a.close();
    const b = acp({ cwd: p });
    await b.init();
    const bytes0 = b.bytesIn;
    const t1 = Date.now();
    const loaded = await b.request('session/load', { sessionId: id, cwd: p, mcpServers: [] }, { timeout: 120000 });
    const loadMs = Date.now() - t1;
    await sleep(1500);
    const afterAnswer = b.raw.filter((r) => r.at > t1 + loadMs && r.m.method === 'session/update').length;
    const counts = {};
    for (const u of b.updates) counts[u.sessionUpdate] = (counts[u.sessionUpdate] ?? 0) + 1;
    info('long conversation', { turns: turnsWanted, buildMs, loadOk: loaded.result !== undefined, loadMs, replayBytes: b.bytesIn - bytes0, updates: b.updates.length, updatesAfterTheAnswer: afterAnswer, counts });
    info('longest replayed line, bytes', Math.max(0, ...b.raw.map((r) => JSON.stringify(r.m).length)));
    await b.close();
  }

  report('the settings file is unchanged at the end', settingsNow() === settings);
  audit.sample();
  audit.sampleSockets();
  for (const a of all) await a.close(2000);
  await sleep(300);
  const alive = audit.alive();
  for (const a of all) a.killGroup('SIGKILL');
  const skipped = audit.killLeftovers();
  audit.stop();
  report('no process of the probe is alive at the end', alive.length === 0, alive.map((x) => `${x.pid} ${x.comm}`).join(', '));
  if (skipped.length) info('pids not killed (reused, or a root never sampled)', skipped);
  report('no agy process ran outside the sandbox during the probe', audit.outside.size === 0);
  report('no process of the probe escaped its tree (the agy binary, started after the probe began, outside the tree; killed)', audit.escaped().length === 0, audit.escaped().join(', '));
  report('every agy root process was read from ps (its start time parsed)', audit.rootsUnparsed().length === 0, audit.rootsUnparsed().join(','));
  const sockets = audit.socketFindings();
  report('every listening socket of the sandboxed tree is bound to a loopback address', sockets.nonLoopbackListeners.length === 0, sockets.nonLoopbackListeners.join(', '));
  report('every inet socket of the sandboxed tree has loopback ends', sockets.nonLoopbackSockets.length === 0, sockets.nonLoopbackSockets.join(', '));
  await fake.close();
  await other.close();
  await sleep(1000);
  const denials = summarizeDenials(sandboxDenials(started, audit.seen.keys()).lines);
  info('sandbox denials (kinds)', denials.length);
  if (outDir) {
    const redact = (t) => t.replaceAll(work, '<work>');
    writeFileSync(join(outDir, 'wire.log'), redact(`${wire.join('\n')}\n`), { flag: 'wx' });
    writeFileSync(join(outDir, 'denials.txt'), redact(`${denials.join('\n')}\n`), { flag: 'wx' });
    // agy's stderr, from the control directory (agy cannot write there).
    for (let i = 0; i < stderrN; i++) {
      const f = join(control, `stderr-${i}.log`);
      if (existsSync(f)) writeFileSync(join(outDir, `stderr-${i}.log`), redact(readFileSync(f, 'utf8')).slice(0, 200000), { flag: 'wx' });
    }
  }
  say(changed === 0 ? '\nall checks match the recorded behaviour' : `\n${changed} check(s) CHANGED`);
  exitCode = changed === 0 ? 0 : 1;
} finally {
  if (!cleanup()) exitCode = 1;
  if (consoleFd !== null) closeSync(consoleFd);
}
process.exit(exitCode);

function rmSettings() {
  writeInWork(work, settingsFile, '{}\n');
}
