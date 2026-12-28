#!/usr/bin/env node
// Opt-in design probe for docs/design/agent-pane-controls.md: what `agy acp` (Antigravity CLI's Agent Client
// Protocol server) does on the wire, compared with what the proposal recorded for agy 1.5.30.
//
// It cannot call a model, sign in or spend quota:
//   - agy runs under `sandbox-exec` with every non-loopback network connection denied, the login keychain
//     and the real agy data directories unreadable, and the agy binary's directory unwritable;
//   - HOME is a throwaway directory inside --work, holding one settings file that selects agy's API-key
//     provider; the key is the literal text "fake-not-a-key" and the endpoint is a fake on 127.0.0.1.
// macOS only (it needs sandbox-exec). Nothing is written outside --work.
//
//   node scripts/agy-acp-probe.mjs --agy "$(command -v agy)" --work tmp/agy-probe-run [--only init,turn]
//
// Each line is `same`, `CHANGED` or `info`. `CHANGED` means the installed agy no longer behaves as the
// proposal records; the exit status is 1 when any line is CHANGED. The wire log is <work>/wire.log.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const agy = flag('--agy');
const workArg = flag('--work');
const only = new Set((flag('--only') ?? 'all').split(','));
const want = (k) => only.has('all') || only.has(k);

if (!agy || !workArg) {
  console.error('usage: agy-acp-probe.mjs --agy <path to the agy binary> --work <new or empty directory> [--only <checks>]');
  process.exit(2);
}
if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
  console.error('this probe needs macOS sandbox-exec: without it nothing stops agy from reaching the network');
  process.exit(2);
}
const work = resolve(workArg);
if (existsSync(work) && readdirSync(work).length > 0) {
  console.error('--work must be a new or empty directory');
  process.exit(2);
}
const bin = realpathSync(agy);
const realHome = os.homedir();
const home = join(work, 'home');
const project = join(work, 'project');
const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
mkdirSync(dirname(settingsFile), { recursive: true });
mkdirSync(join(project, '.agents'), { recursive: true });
writeFileSync(join(project, 'README.md'), '# probe project\n');

const PROFILE = [
  '(version 1)',
  '(allow default)',
  '(deny network-outbound)',
  '(allow network-outbound (remote unix-socket))',
  '(allow network-outbound (remote ip "localhost:*"))',
  `(deny file-write* (subpath "${realHome}/.gemini") (subpath "${realHome}/.antigravity") (subpath "${realHome}/Library/Keychains") (subpath "${dirname(bin)}"))`,
  `(deny file-read* (subpath "${realHome}/.gemini") (subpath "${realHome}/Library/Keychains"))`,
  '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.secd"))',
].join('\n');

const wire = [];
const log = (line) => wire.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let changed = 0;
const report = (name, ok, detail = '') => {
  if (!ok) changed += 1;
  console.log(`${ok ? 'same   ' : 'CHANGED'}  ${name}${detail ? `: ${detail}` : ''}`);
};
const info = (name, detail) => console.log(`info     ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);

// ---- a fake Gemini Developer API on loopback --------------------------------------------------------------
let plan = () => [{ text: 'fake reply' }];
let toolTurns = 0;
const modelCalls = [];
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      /* not JSON */
    }
    log(`FAKE ${req.method} ${req.url.split('?')[0]}`);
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
    modelCalls.push(body);
    const parts = plan(toolTurns++);
    for (let i = 0; i < parts.length; i++) {
      const { delayMs, ...part } = parts[i];
      if (delayMs) await sleep(delayMs);
      if (res.destroyed) return;
      res.write(frame([part], i === parts.length - 1));
    }
    res.end();
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakeEnv = { GEMINI_API_KEY: 'fake-not-a-key', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.address().port}` };
const usePlan = (p) => {
  plan = p;
  toolTurns = 0;
};
const command = (line) => (i) =>
  i % 2 === 0
    ? [{ functionCall: { name: 'run_command', args: { CommandLine: line, WaitMsBeforeAsync: 60000, toolSummary: 'probe' } } }]
    : [{ text: 'After the tool.' }];
const slow = () => [{ text: 'part one. ' }, { text: 'part two. ', delayMs: 2500 }, { text: 'part three.', delayMs: 2500 }];

// ---- one `agy acp` process under the sandbox ------------------------------------------------------------
class Acp {
  constructor(extraArgs = [], env = fakeEnv) {
    this.child = spawn(SANDBOX_EXEC, ['-p', PROFILE, bin, 'acp', '--disable-telemetry', ...extraArgs], {
      cwd: project,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TERM: 'dumb', LANG: 'en_US.UTF-8', ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.nextId = 1;
    this.waiting = new Map();
    this.updates = [];
    this.asked = [];
    this.onAsk = null;
    this.exited = null;
    this.child.on('exit', (code, signal) => {
      this.exited = { code, signal };
      for (const done of this.waiting.values()) done({ exited: true });
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      log(`<< ${line.length > 2000 ? `${line.slice(0, 2000)}... (${line.length})` : line}`);
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.method !== undefined && m.id !== undefined && m.id !== null) {
        this.asked.push(m);
        this.onAsk?.(m);
      } else if (m.method !== undefined) {
        this.updates.push(m.params?.update ?? { sessionUpdate: m.method });
      } else if (this.waiting.has(m.id)) {
        const done = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        done(m);
      }
    });
  }
  write(message) {
    const line = JSON.stringify(message);
    log(`>> ${line}`);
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
  kinds(from = 0) {
    return [...new Set(this.updates.slice(from).map((u) => u.sessionUpdate))];
  }
  async init(clientCapabilities = {}) {
    return this.request('initialize', { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'probe', version: '0' } });
  }
  prompt(sessionId, text) {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, { timeout: 60000 });
  }
  async close(waitMs = 6000) {
    if (!this.exited) {
      this.child.stdin.end();
      for (let waited = 0; !this.exited && waited < waitMs; waited += 100) await sleep(100);
    }
    const clean = this.exited;
    if (!this.exited) this.child.kill('SIGKILL');
    return clean;
  }
}
const answerPermission = (acp, kind) => (m) => {
  if (m.method !== 'session/request_permission') return;
  const option = m.params.options.find((o) => o.kind === kind);
  acp.respond(m.id, { outcome: { outcome: 'selected', optionId: option.optionId } });
};
const settingsBefore = () => readFileSync(settingsFile, 'utf8');

// ---- checks -----------------------------------------------------------------------------------------------
if (want('init')) {
  // No settings file and no key in the environment: nothing agy could sign in with.
  const a = new Acp([], {});
  const init = await a.init();
  const r = init.result ?? {};
  info('agent', `${r.agentInfo?.name} ${r.agentInfo?.version}, protocol ${r.protocolVersion}`);
  report('initialize answers protocol version 1 with an agent version', r.protocolVersion === 1 && typeof r.agentInfo?.version === 'string');
  const session = r.agentCapabilities?.sessionCapabilities ?? {};
  report(
    'session capabilities list, resume, close, fork and loadSession',
    ['list', 'resume', 'close', 'fork'].every((k) => k in session) && r.agentCapabilities?.loadSession === true,
    Object.keys(session).join(','),
  );
  info('auth methods', (r.authMethods ?? []).map((m) => m.id));
  report('a second initialize on one connection is answered', (await a.init()).result?.protocolVersion === 1);
  const bare = await a.request('session/list', {}, { bare: true });
  report('a request without the jsonrpc field is answered', bare.error !== undefined || bare.result !== undefined);
  const refused = await a.request('session/new', { cwd: project, mcpServers: [] });
  report('session/new without credentials is refused with -32000', refused.error?.code === -32000, refused.error?.message);
  const exit = await a.close();
  report('end of input ends the process with status 0', exit?.code === 0, JSON.stringify(exit));
}

writeFileSync(settingsFile, `${JSON.stringify({ modelProvider: 'gemini' }, null, 2)}\n`);
const settings = settingsBefore();
let sessionId = null;
let first = null;

if (want('turn') || want('ask') || want('life') || want('second')) {
  first = new Acp();
  await first.init({ elicitation: { form: {} } });
  const made = await first.request('session/new', { cwd: project, mcpServers: [], sessionId: '11111111-1111-4111-8111-111111111111' });
  sessionId = made.result?.sessionId;
  report('session/new mints its own session id (a requested id is ignored)', typeof sessionId === 'string' && !sessionId.startsWith('1111'));
  info('modes', (made.result?.modes?.availableModes ?? []).map((m) => m.id));
  info('config options', (made.result?.configOptions ?? []).map((o) => o.id));
  report(
    'session/new returns models, modes and config options',
    Boolean(made.result?.models && made.result?.modes) && ['model', 'mode'].every((id) => made.result.configOptions?.some((o) => o.id === id)),
  );
  report('no model call is made before the first prompt', modelCalls.length === 0);
}

if (want('turn')) {
  usePlan(() => [{ text: 'thinking', thought: true }, { text: 'Hello ' }, { text: 'from the fake.', delayMs: 200 }]);
  const from = first.updates.length;
  const done = await first.prompt(sessionId, 'probe prompt');
  await sleep(1500);
  const kinds = first.kinds(from);
  report('a text turn ends with stopReason end_turn and a usage object', done.result?.stopReason === 'end_turn' && Boolean(done.result?.usage));
  report(
    'the turn streams thought, message and usage updates',
    ['agent_thought_chunk', 'agent_message_chunk', 'usage_update'].every((k) => kinds.includes(k)),
    kinds.join(','),
  );
  report('the prompt just sent is not echoed as a user message', !kinds.includes('user_message_chunk'));
  report('the title arrives as session_info_update', kinds.includes('session_info_update'));
  info('tools declared to the model', (modelCalls[0]?.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name)));
}

if (want('ask')) {
  usePlan(command('echo denied > denied.txt'));
  first.onAsk = answerPermission(first, 'reject_once');
  let from = first.asked.length;
  await first.prompt(sessionId, 'run a command, denied');
  const ask = first.asked[from];
  report(
    'a command asks through session/request_permission with exactly allow_once and reject_once',
    ask?.method === 'session/request_permission' && ask.params.options.map((o) => o.kind).join(',') === 'allow_once,reject_once',
    ask?.params?.options?.map((o) => `${o.optionId}:${o.kind}`).join(' '),
  );
  report('a denied command did not run', !existsSync(join(project, 'denied.txt')));

  usePlan(command('echo allowed > allowed.txt'));
  first.onAsk = answerPermission(first, 'allow_once');
  const updatesFrom = first.updates.length;
  await first.prompt(sessionId, 'run a command, allowed');
  const tool = first.updates.slice(updatesFrom).filter((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'completed');
  report('an allowed command ran in the session directory and completed', existsSync(join(project, 'allowed.txt')) && tool.length > 0);

  usePlan((i) =>
    i % 2 === 0
      ? [{ functionCall: { name: 'update_steps', args: { steps: [{ title: 'step one', status: 'in_progress' }] } } }]
      : [{ text: 'Planned.' }],
  );
  const planFrom = first.updates.length;
  await first.prompt(sessionId, 'make a plan');
  const planKinds = first.kinds(planFrom);
  report('plan steps arrive as a tool call, not as an ACP plan update', planKinds.includes('tool_call') && !planKinds.includes('plan'));

  usePlan((i) =>
    i % 2 === 0
      ? [{ functionCall: { name: 'ask_question', args: { questions: [{ question: 'Which colour?', options: ['red', 'blue'], is_multi_select: false }] } } }]
      : [{ text: 'Asked.' }],
  );
  from = first.asked.length;
  first.onAsk = (m) => {
    if (m.method !== 'elicitation/create') return;
    const content = {};
    for (const [key, schema] of Object.entries(m.params.requestedSchema?.properties ?? {})) {
      const value = schema.enum?.[0] ?? schema.oneOf?.[0]?.const;
      if (value !== undefined) content[key] = value;
    }
    first.respond(m.id, { action: 'accept', content });
  };
  const asked = await first.prompt(sessionId, 'ask a question');
  report(
    'a question arrives as elicitation/create in form mode and the turn goes on',
    first.asked[from]?.method === 'elicitation/create' && first.asked[from].params.mode === 'form' && asked.result?.stopReason === 'end_turn',
  );
  first.onAsk = null;
}

if (want('life')) {
  usePlan(slow);
  let started = Date.now();
  let running = first.prompt(sessionId, 'slow turn');
  await sleep(1200);
  first.notify('session/cancel', { sessionId });
  const cancelled = await running;
  report('session/cancel ends the turn with stopReason cancelled', cancelled.result?.stopReason === 'cancelled', `${Date.now() - started - 1200} ms`);

  usePlan(slow);
  running = first.prompt(sessionId, 'slow turn two');
  await sleep(1200);
  const steer = first.prompt(sessionId, 'steering text');
  const [one, two] = await Promise.all([running, steer]);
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
  running = first.prompt(sessionId, 'command left waiting');
  await sleep(2500);
  first.notify('session/cancel', { sessionId });
  await sleep(300);
  if (held) first.respond(held.id, { outcome: { outcome: 'cancelled' } });
  const abandoned = await running;
  report('cancel with a permission request waiting ends the turn and runs nothing', abandoned.result?.stopReason === 'cancelled' && !existsSync(join(project, 'held.txt')));
  first.onAsk = null;

  const accept = await first.request('session/set_mode', { sessionId, modeId: 'accept-edits' });
  const bogus = await first.request('session/set_mode', { sessionId, modeId: 'no-such-mode' });
  report('session/set_mode takes accept-edits and refuses an unknown mode with -32602', accept.result !== undefined && bogus.error?.code === -32602);
  const auto = await first.request('session/set_mode', { sessionId, modeId: 'auto' });
  info('session/set_mode auto', auto.error ? `${auto.error.code} ${auto.error.message}` : 'accepted');
  const level = await first.request('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
  report('session/set_config_option answers with the config options', Array.isArray(level.result?.configOptions));
  await first.request('session/set_mode', { sessionId, modeId: 'default' });
  report('changing mode wrote nothing to the settings file', settingsBefore() === settings);
  const unknown = await first.request('session/prompt', { sessionId: '00000000-0000-4000-8000-000000000000', prompt: [{ type: 'text', text: 'x' }] });
  report('an unknown session id is refused with -32002', unknown.error?.code === -32002);
}

if (want('second')) {
  usePlan(() => [{ text: 'Reply.' }]);
  await first.prompt(sessionId, 'first process, before');
  const second = new Acp();
  await second.init();
  const resumed = await second.request('session/resume', { sessionId, cwd: project, mcpServers: [] });
  const wrote = await second.prompt(sessionId, 'second process');
  report(
    'a second process may resume and prompt a session another process holds (no refusal)',
    resumed.result !== undefined && wrote.result?.stopReason === 'end_turn',
  );
  await second.close();
}

if (first) {
  const exit = await first.close(8000);
  report('the session process ends with status 0 at end of input', exit?.code === 0, JSON.stringify(exit));
}

if (want('reload') && sessionId) {
  const again = new Acp();
  await again.init();
  const listed = await again.request('session/list', { cwd: project });
  report('session/list names the session', (listed.result?.sessions ?? []).some((s) => s.sessionId === sessionId));
  const loaded = await again.request('session/load', { sessionId, cwd: project, mcpServers: [] });
  await sleep(800);
  const kinds = again.kinds();
  report(
    'session/load in a new process replays the conversation as updates',
    loaded.result !== undefined && ['user_message_chunk', 'agent_message_chunk'].every((k) => kinds.includes(k)),
    kinds.join(','),
  );
  const elsewhere = await again.request('session/load', { sessionId, cwd: home, mcpServers: [] });
  report('session/load accepts another directory (a session is not bound to its directory)', elsewhere.result !== undefined);
  again.child.kill('SIGTERM');
  await sleep(2500);
  report('SIGTERM while idle ends the process with status 0', again.exited?.code === 0, JSON.stringify(again.exited));
  await again.close(0);
}

if (want('skip')) {
  // The flag is only ever passed here: under the sandbox, in the throwaway project.
  const skipping = new Acp(['--dangerously-skip-permissions']);
  await skipping.init();
  const made = await skipping.request('session/new', { cwd: project, mcpServers: [] });
  usePlan(command('echo skipped > skipped.txt'));
  await skipping.prompt(made.result?.sessionId, 'run it');
  report(
    '--dangerously-skip-permissions runs a command with no permission request',
    skipping.asked.length === 0 && existsSync(join(project, 'skipped.txt')),
  );
  report('the flag is not visible in the mode the session reports', made.result?.modes?.currentModeId === 'default', made.result?.modes?.currentModeId);
  await skipping.close();
}

if (want('hooks')) {
  writeFileSync(
    join(project, '.agents', 'hooks.json'),
    JSON.stringify({ probe: { SessionStart: [{ type: 'command', command: `touch "${join(project, 'hook-ran.txt')}"` }] } }),
  );
  const hooked = new Acp();
  await hooked.init();
  const made = await hooked.request('session/new', { cwd: project, mcpServers: [] });
  usePlan(() => [{ text: 'Reply.' }]);
  await hooked.prompt(made.result?.sessionId, 'hello');
  await sleep(500);
  report(
    "a repository's SessionStart hook runs with no trust request to the client",
    existsSync(join(project, 'hook-ran.txt')) && hooked.asked.length === 0,
  );
  try {
    const rss = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(hooked.child.pid)]).toString().trim();
    info('resident memory of the agy acp process, KiB', rss);
  } catch {
    /* the process is gone */
  }
  await hooked.close();
}

report('the settings file is unchanged at the end', settingsBefore() === settings);
info('files in the project directory', readdirSync(project).sort());
await new Promise((r) => fake.close(r));
writeFileSync(join(work, 'wire.log'), `${wire.join('\n')}\n`);
console.log(changed === 0 ? '\nall checks match the recorded behaviour' : `\n${changed} check(s) CHANGED`);
process.exit(changed === 0 ? 0 : 1);
