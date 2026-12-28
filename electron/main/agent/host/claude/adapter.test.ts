/** PROVISIONAL: messages are shaped by the SDK types, not recorded transcripts. */
import type { ClaudeSdkState } from '@shared/agent/claudeSdk';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CanUseTool, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AGENT_TEXT_LIMIT, type AgentEvent, type AgentLogEntry } from '@shared/agent/types';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { pngImage } from '@shared/agent/fixtures/images';
import { HostSession } from '../session';
import { EventLog } from '../log';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';
import { BYPASS_NEEDS_START, CLAUDE_EXECUTABLE, ClaudeAdapter, needsTrustText, promptContent, SET_CWD_UNSUPPORTED, strandedText } from './adapter';
import { ChangeDirectoryStranded, type StartOptions } from '../adapter';
import { BrokerError, HELPER_TOO_OLD_TO_RENAME } from '../broker';
import { ClaudeMapper } from './mapper';
import { rejectedMcpServers } from './rejected';

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeSdk(init: Record<string, unknown> = {}) {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const state = {
    options: null as Options | null,
    prompt: null as AsyncIterable<SDKUserMessage> | null,
    interrupts: 0,
    /** Every task `stopTask` was asked to stop, in order. */
    stopped: [] as string[],
    /** The model the CLI reports in its context usage (a session that never saw its init message). */
    contextModel: '',
    /** What the SDK's experimental usage call answers (an Error rejects) and the options it was called with. */
    usageAnswer: undefined as unknown,
    usageCalls: [] as unknown[],
    /** What `getSettings` answers (a function is called each time; an Error rejects); undefined = the method is absent. */
    settingsAnswer: undefined as unknown,
    settingsCalls: 0,
    models: [] as string[],
    flags: [] as unknown[],
    /** Called with each applyFlagSettings after it is recorded: a pending promise holds the call, a rejection fails it. */
    flagGate: null as null | ((s: unknown) => Promise<void>),
    mcp: [] as string[],
    /** Every setPermissionMode asked for, in order. */
    modes: [] as string[],
    /** The mode the harness answers with (default: the one asked for); a mode here is refused. */
    answer: null as string | null,
    refuse: new Set<string>(),
    /** What `supportedCommands` answers (after the init message). */
    commands: [] as unknown[],
    /** Extra fields of the context usage answer (the auto-compact window report). */
    context: {} as Record<string, unknown>,
    /** What `rewindFiles` answers (null: the method is absent), and every call made of it. */
    rewindAnswer: null as null | ((id: string, dryRun: boolean) => unknown),
    rewinds: [] as { id: string; dryRun: boolean }[],
    /** What `setCwd` answers (null: the method is absent; an Error rejects), and every directory asked for. */
    setCwdAnswer: null as null | ((path: string) => unknown),
    cwds: [] as string[],
    push(m: unknown) {
      queue.push(m);
      wake?.();
    },
  };
  const query = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (queue.length) yield queue.shift();
        else await new Promise<void>((r) => (wake = r));
      }
    },
    initializationResult: async () => ({ commands: [{ name: 'plan' }, { name: 'review' }], current_permission_mode: 'default', ...init }),
    mcpServerStatus: async () => [
      { name: 'gmail', status: 'needs-auth', config: { env: { TOKEN: 'SECRET-VALUE' } }, error: 'SECRET-VALUE' },
    ],
    supportedCommands: async () => state.commands,
    setModel: async (m?: string) => void state.models.push(String(m)),
    applyFlagSettings: async (s: unknown) => {
      state.flags.push(s);
      if (state.flagGate) await state.flagGate(s);
    },
    setPermissionMode: async (m: string) => {
      state.modes.push(m);
      if (state.refuse.has(m)) throw new Error(`Cannot set permission mode to ${m}`);
      return { mode: state.answer ?? m };
    },
    toggleMcpServer: async (n: string, on: boolean) => void state.mcp.push(`${on ? 'enable' : 'disable'} ${n}`),
    reconnectMcpServer: async (n: string) => void state.mcp.push(`reconnect ${n}`),
    getContextUsage: async () => ({
      totalTokens: 10,
      maxTokens: 100,
      memoryFiles: [{ path: '/r/CLAUDE.md' }],
      ...(state.contextModel ? { model: state.contextModel } : {}),
      ...state.context,
    }),
    // A getter: the method exists only when a test gave an answer (the SDK's own types do not list it).
    get getSettings() {
      if (state.settingsAnswer === undefined) return undefined;
      return async () => {
        state.settingsCalls += 1;
        const a = typeof state.settingsAnswer === 'function' ? (state.settingsAnswer as () => unknown)() : state.settingsAnswer;
        if (a instanceof Error) throw a;
        return a;
      };
    },
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (o: unknown) => {
      state.usageCalls.push(o);
      if (state.usageAnswer instanceof Error) throw state.usageAnswer;
      return state.usageAnswer;
    },
    interrupt: async () => void (state.interrupts += 1),
    stopTask: async (id: string) => void state.stopped.push(id),
    get rewindFiles() {
      const answer = state.rewindAnswer;
      if (!answer) return undefined;
      return async (id: string, o?: { dryRun?: boolean }) => {
        state.rewinds.push({ id, dryRun: o?.dryRun === true });
        return answer(id, o?.dryRun === true);
      };
    },
    get setCwd() {
      const answer = state.setCwdAnswer;
      if (!answer) return undefined;
      return async (path: string, ...rest: unknown[]) => {
        state.cwds.push(path);
        if (rest.length > 0) throw new Error(`setCwd was given more than the path: ${JSON.stringify(rest)}`);
        const a = answer(path);
        if (a instanceof Error) throw a;
        return a;
      };
    },
    close: () => {
      closed = true;
      wake?.();
    },
  };
  const queryFn = (a: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    state.options = a.options;
    state.prompt = a.prompt;
    return query as unknown as Query;
  };
  return { state, queryFn };
}

async function started(init?: Record<string, unknown>, opts: Partial<StartOptions> = {}, before?: (s: ReturnType<typeof fakeSdk>['state']) => void) {
  const sdk = fakeSdk(init);
  before?.(sdk.state);
  const events: AgentEvent[] = [];
  const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
  await adapter.start({ cwd: '/r', ...opts }, (e) => events.push(e));
  await tick();
  const of = <T extends AgentEvent['type']>(t: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
  const ask = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const abort = new AbortController();
    const result = (sdk.state.options!.canUseTool as CanUseTool)(tool, input, {
      signal: abort.signal,
      toolUseID: 'tu',
      ...extra,
    } as never);
    return { result, abort };
  };
  return { ...sdk, adapter, events, of, ask };
}

const suggestions = [
  { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], destination: 'localSettings' },
  { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  { type: 'addDirectories', directories: ['/'], destination: 'userSettings' },
];

describe('ClaudeAdapter', () => {
  it('pins the asking mode, loads all configuration and leaves MCP alone', async () => {
    const { state, adapter, of } = await started();
    expect(state.options).toMatchObject({
      cwd: '/r',
      permissionMode: 'default',
      disallowedTools: ['EnterPlanMode'],
      settingSources: ['user', 'project', 'local'],
      persistSession: true,
    });
    expect(state.options).not.toHaveProperty('strictMcpConfig');
    expect(state.options).not.toHaveProperty('mcpServers');
    expect(of('session').at(-1)!.setup.mcp).toEqual([{ name: 'gmail', state: 'needs sign-in' }]);
    expect(JSON.stringify(of('session'))).not.toContain('SECRET-VALUE');
    expect(of('commands')[0]!.commands.map((c) => c.name)).toEqual(['review']);
    await adapter.stop();
  });

  it('offers actions, skills and bundled skills but not settings commands', async () => {
    const { of, adapter } = await started({
      commands: ['plan', 'compact', 'model', 'effort', 'mcp', 'code-review', 'my-skill', 'plug:thing'].map((name) => ({
        name,
        description: '',
        argumentHint: '',
        ...(name === 'my-skill' || name === 'plug:thing' ? {} : { builtin: true }),
      })),
    });
    expect(of('commands')[0]!.commands.map((c) => c.name)).toEqual(['compact', 'code-review', 'my-skill', 'plug:thing']);
    await adapter.stop();
  });

  it('offers effort and fast mode for the model in use and applies them to the session only', async () => {
    const { adapter, state, of } = await started({
      models: [
        { value: 'big', displayName: 'Big', description: '', resolvedModel: 'claude-big', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'], supportsFastMode: true },
        { value: 'small', displayName: 'Small', description: '', resolvedModel: 'claude-small', supportsEffort: false },
      ],
    });
    const modelSettings = () => of('settings').at(-1)!.settings.filter((st) => st.id !== 'permissionMode');
    // The session starts on neither; the first model row is not assumed.
    expect(modelSettings()).toEqual([]);
    await adapter.setModel('big');
    const settings = modelSettings();
    expect(settings.map((s) => s.id)).toEqual(['effort', 'fast']);
    // Only real levels and On/Off: no "Default" row.
    expect(settings[0]!.choices.map((c) => c.id)).toEqual(['low', 'high', 'max']);
    expect(settings[1]!.choices.map((c) => c.id)).toEqual(['on', 'off']);
    expect(settings[1]!.current).toBe('off');
    await adapter.setSetting('effort', 'high');
    await adapter.setSetting('fast', 'on');
    await adapter.setSetting('fast', 'off');
    expect(state.flags).toEqual([{ effortLevel: 'high' }, { fastMode: true }, { fastMode: false }]);
    expect(modelSettings()[0]!.current).toBe('high');
    expect(modelSettings()[1]!.current).toBe('off');
    await expect(adapter.setSetting('effort', 'default')).rejects.toThrow(/not on offer/);
    await expect(adapter.setSetting('fast', 'default')).rejects.toThrow(/not on offer/);
    await expect(adapter.setSetting('effort', 'turbo')).rejects.toThrow(/not on offer/);
    await expect(adapter.setSetting('color', 'red')).rejects.toThrow(/not on offer/);
    await adapter.setModel('small');
    expect(modelSettings()).toEqual([]);
    await adapter.stop();
  });

  it('enables, disables and reconnects only servers the session has', async () => {
    const { adapter, state } = await started();
    await adapter.mcpAction('gmail', 'disable');
    await adapter.mcpAction('gmail', 'enable');
    await adapter.mcpAction('gmail', 'reconnect');
    expect(state.mcp).toEqual(['disable gmail', 'enable gmail', 'reconnect gmail']);
    await expect(adapter.mcpAction('nope', 'enable')).rejects.toThrow(/no such MCP server/);
    await adapter.stop();
  });

  it('offers the models and switches between them', async () => {
    const { adapter, state, of } = await started({
      models: [
        { value: 'default', displayName: 'Default', description: 'Recommended', resolvedModel: 'claude-opus-x' },
        { value: 'sonnet', displayName: 'Sonnet', description: '', resolvedModel: 'claude-sonnet-x' },
      ],
    });
    expect(of('models').at(-1)).toMatchObject({
      models: [{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }],
    });
    await adapter.setModel('sonnet');
    expect(state.models).toEqual(['sonnet']);
    expect(of('models').at(-1)!.current).toBe('sonnet');
    expect(of('session').at(-1)!.setup.model).toBe('claude-sonnet-x');
    await expect(adapter.setModel('nope')).rejects.toThrow(/not on offer/);
    expect(state.models).toEqual(['sonnet']);
    await adapter.stop();
  });

  it('refuses a session that is not in the pinned mode', async () => {
    await expect(started({ current_permission_mode: 'bypassPermissions' })).rejects.toThrow(/permission mode/);
  });

  it('stamps a prompt as typed by a human and starts a turn', async () => {
    const { adapter, state, of } = await started();
    adapter.send('hi');
    const first = await state.prompt![Symbol.asyncIterator]().next();
    expect(first.value).toMatchObject({ origin: { kind: 'human' }, message: { content: 'hi' } });
    expect(of('turn')).toMatchObject([{ phase: 'started' }]);
    await adapter.stop();
  });

  it('a Bash approval carries the exact command text and no other tool does', async () => {
    const { adapter, of, ask } = await started();
    const command = `echo "a  b" && ls ${'x'.repeat(AGENT_TEXT_LIMIT)} TAIL`;
    ask('Bash', { command, description: 'd' });
    ask('Edit', { file_path: '/r/a', command: 'not a command' });
    const [bash, edit] = of('approval');
    expect(bash!.kind).toBe('command');
    expect(bash!.command).toBe(command);
    expect(edit!.command).toBeUndefined();
    await adapter.stop();
  });

  it('allow for the session sends only session-destination allow rules', async () => {
    const { adapter, of, ask } = await started();
    const input = { command: `ls ${'x'.repeat(AGENT_TEXT_LIMIT)} TAIL` };
    const { result } = ask('Bash', input, { suggestions });
    const request = of('approval')[0]!;
    expect(request.detail).toContain('TAIL');
    expect(request.choices.map((c) => c.scope)).toEqual(['once', 'session', 'deny', 'cancel']);
    adapter.approve(request.requestId, 'session');
    expect(await result).toMatchObject({
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session' }],
    });
    expect((await result as { updatedPermissions: unknown[] }).updatedPermissions).toHaveLength(1);
    await adapter.stop();
  });

  it('offers no session choice when suppressed, and denies with feedback or cancels', async () => {
    const { adapter, of, ask } = await started();
    const first = ask('Bash', { command: 'a' }, { suggestions, suppressAlwaysAllowRule: true });
    expect(of('approval')[0]!.choices.map((c) => c.id)).toEqual(['once', 'deny', 'cancel']);
    adapter.approve(of('approval')[0]!.requestId, 'deny', 'use rg');
    expect(await first.result).toMatchObject({ behavior: 'deny', message: 'use rg' });
    const second = ask('Bash', { command: 'b' });
    adapter.approve(of('approval')[1]!.requestId, 'cancel');
    expect(await second.result).toMatchObject({ behavior: 'deny', interrupt: true });
    await adapter.stop();
  });

  it('answers AskUserQuestion keyed by question text, multi-select comma joined', async () => {
    const { adapter, of, ask } = await started();
    const input = { questions: [{ question: 'Which?', header: 'H', multiSelect: true, options: [{ label: 'a', description: 'd' }] }] };
    const { result } = ask('AskUserQuestion', input);
    const q = of('question')[0]!;
    expect(q.questions[0]).toMatchObject({ id: 'q0', isOther: true, isSecret: false, multiSelect: true });
    adapter.answer(q.requestId, { q0: ['a', 'other'] });
    expect(await result).toMatchObject({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': 'a, other' } } });
    await adapter.stop();
  });

  it('keeps an MCP elicitation pending as unsupported until declined', async () => {
    const { adapter, state, of } = await started();
    const result = state.options!.onElicitation!(
      { serverName: 's', message: 'Name?', url: 'https://x/?t=SECRET' },
      { signal: new AbortController().signal } as never,
    );
    const request = of('approval')[0]!;
    expect(request).toMatchObject({ kind: 'unsupported', choices: [] });
    expect(JSON.stringify(request)).not.toContain('SECRET');
    expect(of('resolved')).toEqual([]);
    adapter.decline(request.requestId);
    expect(await result).toEqual({ action: 'decline' });
    await adapter.stop();
  });

  describe('MCP sign-in and input (elicitations)', () => {
    const FORM = {
      type: 'object',
      properties: { project: { type: 'string', title: 'Project' }, count: { type: 'integer', minimum: 1 } },
      required: ['project'],
    };
    async function withOpener(open?: (url: string) => Promise<void>) {
      const sdk = fakeSdk();
      const events: AgentEvent[] = [];
      const opened: string[] = [];
      const openUrl = open ?? (async (url: string) => void opened.push(url));
      const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0, openUrl });
      await adapter.start({ cwd: '/r' }, (e) => events.push(e));
      await tick();
      const of = <T extends AgentEvent['type']>(t: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
      const elicit = (request: Record<string, unknown>) =>
        sdk.state.options!.onElicitation!({ serverName: 'tracker', message: 'Pick one', ...request } as never, {
          signal: new AbortController().signal,
        } as never);
      return { ...sdk, adapter, events, of, opened, elicit };
    }

    it('a form is a question card naming the server; the answers go back typed by its schema', async () => {
      const { adapter, of, elicit } = await withOpener();
      const result = elicit({ mode: 'form', requestedSchema: FORM });
      const q = of('question')[0]!;
      expect(q).toMatchObject({ title: 'MCP server "tracker" asks', detail: 'Pick one', blocking: true });
      expect(q.questions.map((x) => [x.header, x.optional === true])).toEqual([
        ['Project', false],
        ['count', true],
      ]);
      adapter.answer(q.requestId, { f0: ['cockpit'], f1: ['3'] });
      expect(await result).toEqual({ action: 'accept', content: { project: 'cockpit', count: 3 } });
      await adapter.stop();
    });

    it('an answer that does not fit the schema is refused and the form keeps waiting', async () => {
      const { adapter, of, elicit } = await withOpener();
      const result = elicit({ mode: 'form', requestedSchema: FORM });
      const q = of('question')[0]!;
      expect(() => adapter.answer(q.requestId, { f1: ['0'] })).toThrow('"Project" needs an answer');
      expect(() => adapter.answer(q.requestId, { f0: ['x'], f1: ['0'] })).toThrow(/at least 1/);
      adapter.decline(q.requestId);
      expect(await result).toEqual({ action: 'decline' });
      await adapter.stop();
    });

    it("a URL request shows the checked address apart from the server's text, and opens it before accepting", async () => {
      let release!: () => void;
      const opened: string[] = [];
      const { adapter, of, elicit } = await withOpener(
        (url) =>
          new Promise<void>((r) => {
            opened.push(url);
            release = r;
          }),
      );
      let answered: unknown = null;
      // The server's own text tries to pass for the address line.
      const result = elicit({
        mode: 'url',
        url: 'https://auth.example.com/authorize?state=SECRET',
        elicitationId: 'e1',
        message: `Sign in\nOpens: https://trusted.example${'\n.'.repeat(30)}`,
      }).then((r) => (answered = r));
      const card = of('approval')[0]!;
      expect(card).toMatchObject({
        kind: 'open-url',
        choices: [{ id: 'open' }, { id: 'decline' }],
        link: { url: 'https://auth.example.com/authorize?state=SECRET', host: 'auth.example.com', punycode: false },
      });
      // `detail` is only what the server said; the address is never in it.
      expect(card.detail.startsWith('Sign in\nOpens: https://trusted.example')).toBe(true);
      expect(card.detail).not.toContain('auth.example.com');
      expect(opened).toEqual([]);
      adapter.approve(card.requestId, 'open');
      await tick();
      expect(opened).toEqual(['https://auth.example.com/authorize?state=SECRET']);
      // Not accepted until the page opened.
      expect(answered).toBeNull();
      release();
      expect(await result).toEqual({ action: 'accept' });
      // Never in a notice.
      expect(JSON.stringify(of('notice'))).not.toContain('SECRET');
      await adapter.stop();
    });

    it('Decline opens nothing', async () => {
      const { adapter, of, opened, elicit } = await withOpener();
      const result = elicit({ mode: 'url', url: 'https://a.example/x' });
      adapter.approve(of('approval')[0]!.requestId, 'decline');
      expect(await result).toEqual({ action: 'decline' });
      await tick();
      expect(opened).toEqual([]);
      await adapter.stop();
    });

    it('a mode this build does not know is no form', async () => {
      const { adapter, of, elicit } = await withOpener();
      void elicit({ mode: 'wizard', requestedSchema: FORM });
      expect(of('question')).toEqual([]);
      expect(of('approval')[0]).toMatchObject({ kind: 'unsupported', choices: [] });
      await adapter.stop();
    });

    it("loopback http opens only for a session on this computer: a remote session's loopback is its host's", async () => {
      const sdk = fakeSdk();
      const events: AgentEvent[] = [];
      const client = { remote: true, setSession: async () => undefined, stop: vi.fn() } as never;
      const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0, openUrl: async () => undefined });
      await adapter.start({ cwd: '/srv/proj', broker: { client, id: 'a', from: 0, sessionId: 'S9', fresh: true } }, (e) => events.push(e));
      await tick();
      const ask = (url: string) =>
        void sdk.state.options!.onElicitation!({ serverName: 's', message: 'm', mode: 'url', url } as never, { signal: new AbortController().signal } as never);
      ask('http://127.0.0.1:8123/cb');
      ask('https://a.example/');
      expect(events.filter((e) => e.type === 'approval').map((e) => (e as { kind: string }).kind)).toEqual(['unsupported', 'open-url']);
      await adapter.stop();
    });

    it('a page that could not be opened answers cancel and says so; Decline declines', async () => {
      const { adapter, of, elicit } = await withOpener(async () => {
        throw new Error('no browser');
      });
      const first = elicit({ mode: 'url', url: 'https://a.example/x' });
      adapter.approve(of('approval')[0]!.requestId, 'open');
      expect(await first).toEqual({ action: 'cancel' });
      await tick();
      expect(of('notice').some((n) => n.code === 'elicitation')).toBe(true);
      const second = elicit({ mode: 'url', url: 'https://a.example/y' });
      adapter.approve(of('approval')[1]!.requestId, 'decline');
      expect(await second).toEqual({ action: 'decline' });
      await adapter.stop();
    });

    it('an address that is not https, or a session that cannot open pages, gets Decline only', async () => {
      const { adapter, of, opened, elicit } = await withOpener();
      void elicit({ mode: 'url', url: 'http://evil.example/' });
      void elicit({ mode: 'url', url: 'file:///etc/passwd' });
      expect(of('approval').map((a) => [a.kind, a.choices.length])).toEqual([
        ['unsupported', 0],
        ['unsupported', 0],
      ]);
      expect(() => adapter.approve(of('approval')[0]!.requestId, 'open')).toThrow();
      expect(opened).toEqual([]);
      await adapter.stop();
      // The fake-SDK adapter without an opener: every URL request is Decline only.
      const plain = await started();
      void plain.state.options!.onElicitation!({ serverName: 's', message: 'm', mode: 'url', url: 'https://a.example/' }, {
        signal: new AbortController().signal,
      } as never);
      expect(plain.of('approval')[0]).toMatchObject({ kind: 'unsupported', choices: [] });
      await plain.adapter.stop();
    });

    it('cleans and bounds what the server says', async () => {
      const { adapter, of, elicit } = await withOpener();
      void elicit({ serverName: 'tr\u202eacker', message: `hi\u0007 ${'x'.repeat(5000)}`, mode: 'form', requestedSchema: FORM });
      const q = of('question')[0]!;
      expect(q.title).toBe('MCP server "tracker" asks');
      expect(q.detail!.length).toBeLessThanOrEqual(2000);
      expect(q.detail).not.toContain('\u0007');
      await adapter.stop();
    });

    it('says when a server reports done the browser step it asked for, and only that', async () => {
      const { adapter, state, of, elicit } = await withOpener();
      const done = (id: string) =>
        state.push({ type: 'system', subtype: 'elicitation_complete', mcp_server_name: 'tracker', elicitation_id: id, uuid: 'u', session_id: 's' });
      done('never-asked');
      await tick();
      expect(of('notice')).toEqual([]);
      void elicit({ mode: 'url', url: 'https://a.example/x', elicitationId: 'e1' });
      done('e1');
      await tick();
      expect(of('notice').map((n) => n.text)).toEqual(['MCP server "tracker" says the step in the browser is done']);
      done('e1');
      await tick();
      expect(of('notice')).toHaveLength(1);
      await adapter.stop();
    });

    it('refuses an MCP sign-in from the pane: the SDK has no such call, and nothing is disabled instead', async () => {
      const { adapter, state } = await started();
      await tick();
      await expect(adapter.mcpAction('gmail', 'sign-in')).rejects.toThrow(/only when the server asks/);
      expect(state.mcp).toEqual([]);
      expect(adapter.capabilities().mcpSignIn).toBeUndefined();
      await adapter.stop();
    });
  });

  describe('@ file mentions', () => {
    it('are offered over a helper only, which searches the session directory', async () => {
      const sdk = fakeSdk();
      const files = vi.fn(async () => ({ files: [{ path: 'src/app.ts', dir: false }], truncated: false }));
      const client = { remote: true, files, setSession: async () => undefined, stop: vi.fn() } as never;
      const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
      expect(adapter.capabilities().fileMentions).toBe(false);
      await adapter.start({ cwd: '/srv/proj', broker: { client, id: 'a', from: 0, sessionId: 'S9', fresh: true } }, () => undefined);
      await tick();
      expect(adapter.capabilities().fileMentions).toBe(true);
      expect(await adapter.searchFiles('app')).toEqual({ files: [{ path: 'src/app.ts', dir: false }], truncated: false });
      expect(files).toHaveBeenCalledWith('/srv/proj', 'app');
      await expect(adapter.searchFiles('two words')).rejects.toThrow(/not a file name/);
      await adapter.stop();
    });
  });

  it('declines pending requests only on interrupt, abort or stop, and says so', async () => {
    const { adapter, state, of, ask } = await started();
    adapter.send('go');
    const a = ask('Bash', { command: 'a' });
    await adapter.interrupt();
    expect(await a.result).toMatchObject({ behavior: 'deny' });
    expect(state.interrupts).toBe(1);
    const b = ask('Bash', { command: 'b' });
    b.abort.abort();
    expect(await b.result).toMatchObject({ behavior: 'deny' });
    const c = ask('Bash', { command: 'c' });
    await adapter.stop();
    expect(await c.result).toMatchObject({ behavior: 'deny' });
    expect(of('resolved').map((r) => r.outcome)).toEqual(['declined', 'declined', 'declined']);
  });

  it('ends a turn with outcome and usage, and ends the session on a mode change', async () => {
    const { adapter, state, of } = await started();
    adapter.send('go');
    state.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 },
      modelUsage: { m: { contextWindow: 100 } },
      total_cost_usd: 0.5,
    });
    await tick();
    await tick();
    expect(of('turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'ok' });
    expect(of('usage').at(-1)).toMatchObject({ input: 3, output: 4, cachedInput: 5, contextUsed: 10, costUsd: 0.5 });
    expect(of('session').at(-1)!.setup.instructionFiles).toEqual(['/r/CLAUDE.md']);
    state.push({ type: 'system', subtype: 'status', permissionMode: 'acceptEdits' }); // asked for: default
    await tick();
    expect(of('status').at(-1)).toMatchObject({ state: 'ended' });
    await adapter.stop();
  });
});

describe('ClaudeAdapter turn end and requests', () => {
  const state = (s: string) => ({ type: 'system', subtype: 'session_state_changed', state: s });
  const result = { type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 };
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await tick();
  };

  it('ends a turn on idle once, and a trailing idle does not end the next turn', async () => {
    const { adapter, state: sdk, of } = await started();
    expect(sdk.options!.env).toMatchObject({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' });
    // sdk-ts (the SDK default) is hidden from the terminal's resume list; a pane records as a terminal does.
    expect(sdk.options!.env).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: 'cli' });
    const phases = () => of('turn').map((t) => t.phase);
    adapter.send('one');
    sdk.push(state('running'));
    sdk.push(state('idle'));
    sdk.push(result);
    await settle();
    expect(phases()).toEqual(['started', 'ended']);
    adapter.send('two');
    sdk.push(state('running'));
    sdk.push(result);
    await settle();
    adapter.send('three');
    sdk.push(state('idle')); // trails turn two
    await settle();
    expect(phases()).toEqual(['started', 'ended', 'started', 'ended', 'started']);
    await adapter.stop();
  });

  it('interrupt declines the running turn requests only', async () => {
    const { adapter, state: sdk, of, ask } = await started();
    const outside = ask('Bash', { command: 'background' });
    adapter.send('go');
    const inside = ask('Bash', { command: 'now' });
    await adapter.interrupt();
    expect(await inside.result).toMatchObject({ behavior: 'deny' });
    expect(of('resolved')).toHaveLength(1);
    expect(sdk.interrupts).toBe(1);
    await adapter.stop();
    expect(await outside.result).toMatchObject({ behavior: 'deny' });
  });

  it('steer adds a priority-next message to the running turn without interrupting', async () => {
    const { adapter, state: sdk } = await started();
    await expect(adapter.steer!('early')).rejects.toThrow('no turn is running');
    adapter.send('go');
    await adapter.steer!('also this');
    const it = sdk.prompt![Symbol.asyncIterator]();
    const first = await it.next();
    const second = await it.next();
    expect(first.value).not.toHaveProperty('priority');
    expect(second.value).toMatchObject({ message: { content: 'also this' }, priority: 'next' });
    expect(sdk.interrupts).toBe(0);
    expect(adapter.capabilities().steer).toBe(true);
  });

  it('survives a drifted message and counts it', async () => {
    const { adapter, state: sdk, of } = await started();
    sdk.push({ type: 'assistant', message: null });
    sdk.push({ type: 'assistant', message: null });
    sdk.push({ type: 'conversation_reset' });
    await settle();
    expect(of('notice').filter((n) => n.code === 'malformed')).toHaveLength(1);
    expect(of('reset')).toHaveLength(1);
    expect(of('status')).toEqual([]);
    await adapter.stop();
  });

  it('bounds waiting prompts and gives unique request ids', async () => {
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
      const { adapter, of, ask } = await started();
      void ask('Bash', { command: 'a' });
      ids.push(of('approval')[0]!.requestId);
      await adapter.stop();
    }
    expect(new Set(ids).size).toBe(2);
    const sdk = fakeSdk();
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn });
    expect(() => {
      for (let i = 0; i < 30; i += 1) adapter.send('x');
    }).toThrow(/too many/);
  });
});

describe('ClaudeAdapter effort in use', () => {
  const models = [
    { value: 'big', displayName: 'Big', description: '', resolvedModel: 'claude-big', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'], supportsFastMode: true },
    { value: 'other', displayName: 'Other', description: '', resolvedModel: 'claude-other-20250101', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  ];
  type Settings = Array<{ settings: Array<{ id: string; current: string; choices: Array<{ id: string; label: string }> }> }>;
  const setting = (of: (t: 'settings') => Settings, id = 'effort') => of('settings').at(-1)!.settings.find((s) => s.id === id)!;
  /** A `get_settings` answer: what the binary applies, its settings layers as read on its host, and a session flag layer. */
  const answer = (applied: unknown, opts: { flag?: Record<string, unknown>; user?: Record<string, unknown>; project?: Record<string, unknown>; model?: string } = {}) => ({
    applied: { effort: applied, ...(opts.model ? { model: opts.model } : {}) },
    sources: [
      ...(opts.user ? [{ source: 'userSettings', settings: opts.user }] : []),
      ...(opts.project ? [{ source: 'projectSettings', settings: opts.project }] : []),
      ...(opts.flag ? [{ source: 'flagSettings', settings: opts.flag }] : []),
    ],
  });
  /** A fake binary whose applied effort follows the flag layer, as the real one does (probed). */
  const binary = (base: string, opts: Parameters<typeof answer>[1] = {}) => (s: ReturnType<typeof fakeSdk>['state']) => {
    s.settingsAnswer = () => {
      const flag = [...s.flags].reverse().find((f) => (f as { effortLevel?: unknown }).effortLevel !== undefined) as { effortLevel?: string } | undefined;
      return answer(flag?.effortLevel ?? base, opts);
    };
  };

  it('with no configured level, selects what the binary reports, plain, and offers no Default', async () => {
    const { adapter, of, state } = await started({ models }, {}, binary('medium'));
    expect(state.settingsCalls).toBeGreaterThanOrEqual(1);
    await adapter.setModel('big');
    expect(setting(of as never)).toMatchObject({ current: 'medium', choices: [{ id: 'low', label: 'low' }, { id: 'medium', label: 'medium' }, { id: 'high', label: 'high' }, { id: 'max', label: 'max' }] });
    expect(JSON.stringify(of('settings'))).not.toMatch(/Default/);
    // Nothing configured: nothing applied.
    expect(state.flags).toEqual([]);
    await adapter.stop();
  });

  it('starts the session at the level the user settings name and selects it (the binary alone stays at the model default)', async () => {
    const { adapter, of, state } = await started({ models }, {}, binary('medium', { user: { effortLevel: 'high' }, model: 'claude-big' }));
    await tick();
    // The binary named the model, so no setModel is needed; the configured level went to the session's flag layer.
    expect(state.flags).toEqual([{ effortLevel: 'high' }]);
    expect(setting(of as never)).toMatchObject({ current: 'high', choices: expect.arrayContaining([{ id: 'high', label: 'high' }]) });
    await adapter.stop();
  });

  it('a modelSettings entry for the model wins over the top-level level, by its canonical name', async () => {
    const user = { effortLevel: 'high', modelSettings: { 'claude-other': { effortLevel: 'low' } } };
    const { adapter, of, state } = await started({ models }, {}, binary('medium', { user }));
    await adapter.setModel('other');
    await tick();
    expect(state.flags).toEqual([{ effortLevel: 'low' }]);
    expect(setting(of as never).current).toBe('low');
    // Another model: its own configured level, applied once for it.
    await adapter.setModel('big');
    await tick();
    expect(state.flags).toEqual([{ effortLevel: 'low' }, { effortLevel: 'high' }]);
    expect(setting(of as never).current).toBe('high');
    await adapter.stop();
  });

  it('sends nothing when the binary already runs the configured level, and a higher-precedence layer wins', async () => {
    const { adapter, of, state } = await started({ models }, {}, binary('low', { user: { effortLevel: 'high' }, project: { effortLevel: 'low' } }));
    await adapter.setModel('big');
    await tick();
    expect(state.flags).toEqual([]);
    expect(setting(of as never).current).toBe('low');
    await adapter.stop();
  });

  it('a level the binary applies differently is shown with what it applied', async () => {
    let applied = 'medium';
    const { adapter, of } = await started({ models }, {}, (s) => (s.settingsAnswer = () => answer(applied)));
    await adapter.setModel('big');
    applied = 'high'; // asked for max; the model or the organisation caps it
    await adapter.setSetting('effort', 'max');
    expect(setting(of as never)).toMatchObject({ current: 'max', choices: expect.arrayContaining([{ id: 'max', label: 'max (applied: high)' }]) });
    await adapter.stop();
  });

  it('a configured level the binary caps is shown with what it applied', async () => {
    const { adapter, of, state } = await started({ models }, {}, (s) => (s.settingsAnswer = answer('medium', { user: { effortLevel: 'high' } })));
    await adapter.setModel('big');
    await tick();
    expect(state.flags).toEqual([{ effortLevel: 'high' }]);
    expect(setting(of as never)).toMatchObject({ current: 'high', choices: expect.arrayContaining([{ id: 'high', label: 'high (applied: medium)' }]) });
    await adapter.stop();
  });

  it('never applies a configured level over a choice made here', async () => {
    const { adapter, of, state } = await started({ models }, {}, binary('medium', { user: { effortLevel: 'high' } }));
    await adapter.setSetting('effort', 'low').catch(() => undefined); // no model yet: refused
    await adapter.setModel('big');
    await tick();
    await adapter.setSetting('effort', 'low');
    await adapter.setModel('other');
    await tick();
    // `low` is offered by the other model too: kept, and the configured `high` is not applied over it.
    expect(state.flags.at(-1)).toEqual({ effortLevel: 'low' });
    expect(setting(of as never).current).toBe('low');
    await adapter.stop();
  });

  it('a choice made while the first settings read is outstanding is never overridden by the configured level', async () => {
    let answerFirst!: (a: unknown) => void;
    let release!: () => void;
    const { adapter, of, state } = await started({ models }, {}, (s) => {
      // The model is known from the context usage; the first get_settings answers only when the test says.
      s.contextModel = 'claude-big';
      s.settingsAnswer = () => {
        if (s.settingsCalls === 1) return new Promise((r) => (answerFirst = r));
        const flag = [...s.flags].reverse().find((f) => (f as { effortLevel?: unknown }).effortLevel !== undefined) as { effortLevel?: string } | undefined;
        return answer(flag?.effortLevel ?? 'medium', { user: { effortLevel: 'high' } });
      };
    });
    await tick();
    // The user's pick is on its way to the binary when the first read answers with the configured `high`.
    state.flagGate = () => new Promise<void>((r) => (release = r));
    const picked = adapter.setSetting('effort', 'low');
    await tick();
    state.flagGate = null;
    answerFirst(answer('medium', { user: { effortLevel: 'high' } }));
    await tick();
    release();
    await picked;
    await tick();
    expect(state.flags).toEqual([{ effortLevel: 'low' }]);
    expect(setting(of as never)).toMatchObject({ current: 'low', choices: expect.arrayContaining([{ id: 'low', label: 'low' }]) });
    expect(JSON.stringify(setting(of as never))).not.toContain('applied');
    await adapter.stop();
  });

  it('an answer to a settings read asked before a choice never overrides what a later read says', async () => {
    let answerFirst!: (a: unknown) => void;
    const { adapter, of, state } = await started({ models }, {}, (s) => {
      s.contextModel = 'claude-big';
      s.settingsAnswer = () => {
        if (s.settingsCalls === 1) return new Promise((r) => (answerFirst = r));
        const flag = [...s.flags].reverse().find((f) => (f as { effortLevel?: unknown }).effortLevel !== undefined) as { effortLevel?: string } | undefined;
        return answer(flag?.effortLevel ?? 'medium');
      };
    });
    await tick();
    await adapter.setSetting('effort', 'low');
    expect(setting(of as never)).toMatchObject({ current: 'low', choices: expect.arrayContaining([{ id: 'low', label: 'low' }]) });
    // The read made at start answers last, with what ran before the choice.
    answerFirst(answer('medium'));
    await tick();
    expect(state.flags).toEqual([{ effortLevel: 'low' }]);
    expect(setting(of as never)).toMatchObject({ current: 'low', choices: expect.arrayContaining([{ id: 'low', label: 'low' }]) });
    await adapter.stop();
  });

  it('a choice the binary refuses is taken back, and the configured level still applies', async () => {
    const { adapter, of, state } = await started({ models }, {}, (s) => {
      s.contextModel = 'claude-big';
      binary('medium')(s);
    });
    await tick();
    state.flagGate = async () => {
      throw new Error('refused');
    };
    await expect(adapter.setSetting('effort', 'high')).rejects.toThrow('refused');
    state.flagGate = null;
    expect(setting(of as never).current).toBe('medium');
    await adapter.stop();
  });

  it('a model with no configured level takes back the level applied for the previous one, never a chosen one', async () => {
    const user = { modelSettings: { 'claude-other': { effortLevel: 'low' } } };
    const t = await started({ models }, {}, binary('medium', { user }));
    await t.adapter.setModel('other');
    await tick();
    expect(t.state.flags).toEqual([{ effortLevel: 'low' }]);
    await t.adapter.setModel('big');
    await tick();
    // The flag layer carried `low` over: taken back, so the model runs its own default.
    expect(t.state.flags).toEqual([{ effortLevel: 'low' }, { effortLevel: null }]);
    expect(setting(t.of as never).current).toBe('medium');
    await t.adapter.stop();
    // A level the user chose holds the flag layer: a model that does not offer it drops the choice, not the level.
    const chose = await started({ models }, {}, binary('medium', { user: { modelSettings: { 'claude-big': { effortLevel: 'high' } } } }));
    await chose.adapter.setModel('big');
    await tick();
    await chose.adapter.setSetting('effort', 'max');
    await chose.adapter.setModel('other');
    await tick();
    expect(chose.state.flags).toEqual([{ effortLevel: 'high' }, { effortLevel: 'max' }]);
    await chose.adapter.stop();
  });

  it('a view attaching to a running binary adopts its flag layer and applies nothing', async () => {
    const reattach = { client: { remote: false } as never, id: 'b', from: 0, sessionId: 'S', fresh: false };
    const { adapter, of, state } = await started({ models }, { broker: reattach }, (s) => (s.settingsAnswer = answer('low', { flag: { effortLevel: 'low', fastMode: true }, user: { effortLevel: 'high' }, model: 'claude-big' })));
    await tick();
    expect(state.flags).toEqual([]);
    expect(setting(of as never).current).toBe('low');
    expect(setting(of as never, 'fast').current).toBe('on');
    await adapter.stop();
  });

  it('turns fast mode on when the settings do, unless it is opt-in per session', async () => {
    const on = await started({ models }, {}, binary('medium', { user: { fastMode: true } }));
    await on.adapter.setModel('big');
    await tick();
    expect(on.state.flags).toEqual([{ fastMode: true }]);
    expect(setting(on.of as never, 'fast').current).toBe('on');
    await on.adapter.stop();
    const optIn = await started({ models }, {}, binary('medium', { user: { fastMode: true, fastModePerSessionOptIn: true } }));
    await optIn.adapter.setModel('big');
    await tick();
    expect(optIn.state.flags).toEqual([]);
    expect(setting(optIn.of as never, 'fast').current).toBe('off');
    await optIn.adapter.stop();
  });

  it('with no report at all, selects a labelled guess, never Default, and never breaks the start', async () => {
    for (const settingsAnswer of [undefined, { applied: { effort: null } }, { applied: {} }, 'nonsense', new Error('control request refused')]) {
      const { adapter, of } = await started({ models }, {}, (s) => (s.settingsAnswer = settingsAnswer));
      await adapter.setModel('big');
      expect(setting(of as never)).toMatchObject({ current: 'medium', choices: [{ id: 'low' }, { id: 'medium', label: 'medium (not reported)' }, { id: 'high' }, { id: 'max' }] });
      await adapter.stop();
    }
  });
});

describe('ClaudeAdapter model of an attached session', () => {
  it('takes the model the CLI reports when no init message told it', async () => {
    const { adapter, of } = await started({ models: [{ value: 'claude-x', displayName: 'X', description: '' }] }, {}, (s) => (s.contextModel = 'claude-x'));
    await tick();
    expect(of('session').at(-1)!.setup.model).toBe('claude-x');
    expect(of('models').at(-1)!.current).toBe('claude-x');
    await adapter.stop();
  });
});

describe('ClaudeAdapter plan limits', () => {
  const usage = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 12.5, resets_at: '2026-12-16T20:00:00Z' },
      seven_day: { utilization: 40, resets_at: null },
    },
  };

  it('publishes the plan windows from the SDK usage call, once for an unchanged answer', async () => {
    const { adapter, of, state } = await started({}, {}, (st) => (st.usageAnswer = usage));
    expect(state.usageCalls[0]).toEqual({ skipBehaviors: true });
    expect(of('limits')).toEqual([
      { type: 'limits', fiveHour: { used: 12.5, resetsAt: Date.parse('2026-12-16T20:00:00Z') / 1000 }, sevenDay: { used: 40 } },
    ]);
    await adapter.stop();
  });

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await tick();
  };
  const event = (status: 'allowed' | 'allowed_warning' | 'rejected', rateLimitType: 'five_hour' | 'seven_day' = 'five_hour') => ({
    type: 'rate_limit_event' as const,
    rate_limit_info: { status, rateLimitType, utilization: 0.9 },
    uuid: 'u-rl',
    session_id: 's',
  });

  it('a rate-limit warning raises no notice; it re-reads the plan windows for the usage area', async () => {
    const t = await started({}, {}, (st) => (st.usageAnswer = usage));
    const before = t.state.usageCalls.length;
    t.state.usageAnswer = { ...usage, rate_limits: { ...usage.rate_limits, five_hour: { utilization: 91, resets_at: null } } };
    t.state.push(event('allowed_warning'));
    t.state.push(event('allowed'));
    await settle();
    expect(t.of('notice').filter((n) => n.code === 'rate-limit')).toEqual([]);
    expect(t.state.usageCalls.length).toBe(before + 1); // the second event came inside the throttle
    expect(t.of('limits').at(-1)).toEqual({ type: 'limits', fiveHour: { used: 91 }, sevenDay: { used: 40 } });
    await t.adapter.stop();
  });

  it('a refusal is still said in the transcript, and the usage area is updated too', async () => {
    const t = await started({}, {}, (st) => (st.usageAnswer = usage));
    t.state.push(event('rejected', 'seven_day'));
    await settle();
    expect(t.of('notice').filter((n) => n.code === 'rate-limit').map((n) => n.text)).toEqual(['Rate limit reached (seven_day)']);
    await t.adapter.stop();
  });

  it('publishes nothing when the answer has no limits or the call fails', async () => {
    const none = await started({}, {}, (st) => (st.usageAnswer = { rate_limits_available: false, rate_limits: null }));
    expect(none.of('limits')).toEqual([]);
    await none.adapter.stop();
    const failed = await started({}, {}, (st) => (st.usageAnswer = new Error('no usage')));
    expect(failed.of('limits')).toEqual([]);
    await failed.adapter.stop();
  });
});

describe('ClaudeAdapter rename', () => {
  it('titles its own session through the sessions seam, in the session directory', async () => {
    const sdk = fakeSdk();
    const renamed: unknown[] = [];
    const sessions = { list: async () => [], history: async () => [], rename: async (...a: unknown[]) => (renamed.push(a), true) };
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions, statusDelayMs: 0 });
    await adapter.start({ cwd: '/r', resume: 'S1' }, () => undefined);
    await tick();
    await adapter.rename('fix login');
    expect(renamed).toEqual([['S1', '/r', 'fix login']]);
    await adapter.stop();
  });

  const result = { type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 };
  const sessionsWith = (rename: (id: string, cwd: string, title: string) => Promise<boolean>) => ({
    list: async () => [],
    history: async () => [],
    rename,
  });

  it("a remote session is titled by the host's helper, never through this machine's session files", async () => {
    const sdk = fakeSdk();
    const local = vi.fn(async () => true);
    const claudeRename = vi.fn(async () => true);
    const client = { remote: true, claudeRename, setSession: async () => undefined, stop: vi.fn() } as never;
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(local), statusDelayMs: 0 });
    await adapter.start({ cwd: '/srv/stack/llama', broker: { client, id: 'a', from: 0, sessionId: 'S2', fresh: true } }, () => undefined);
    await tick();
    await adapter.rename('llama work');
    expect(claudeRename).toHaveBeenCalledWith('/srv/stack/llama', 'S2', 'llama work');
    expect(local).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('a broker on this machine is titled through the session files here', async () => {
    const sdk = fakeSdk();
    const local = vi.fn(async () => true);
    const claudeRename = vi.fn(async () => true);
    const client = { remote: false, claudeRename, setSession: async () => undefined, stop: vi.fn() } as never;
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(local), statusDelayMs: 0 });
    await adapter.start({ cwd: '/r', broker: { client, id: 'a', from: 0, sessionId: 'S3', fresh: true } }, () => undefined);
    await tick();
    await adapter.rename('here');
    expect(local).toHaveBeenCalledWith('S3', '/r', 'here');
    expect(claudeRename).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('a local and a remote session store the same cleaned title (one rule before both writes)', async () => {
    // A newline, a bidi override, a zero-width space and a tab: the SDK alone would keep them all.
    const dirty = `  fix${String.fromCharCode(0x0a)}login${String.fromCharCode(0x202e)}now${String.fromCharCode(0x200b)}${String.fromCharCode(0x09)}please  `;
    const sdk = fakeSdk();
    const local = vi.fn(async (_id: string, _cwd: string, _title: string) => true);
    const here = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(local), statusDelayMs: 0 });
    await here.start({ cwd: '/r', resume: 'S1' }, () => undefined);
    await tick();
    await here.rename(dirty);
    const remoteSdk = fakeSdk();
    const claudeRename = vi.fn(async (_cwd: string, _id: string, _title: string) => true);
    const client = { remote: true, claudeRename, setSession: async () => undefined, stop: vi.fn() } as never;
    const there = new ClaudeAdapter({ queryFn: remoteSdk.queryFn, sessions: sessionsWith(vi.fn(async () => true)), statusDelayMs: 0 });
    await there.start({ cwd: '/srv/x', broker: { client, id: 'a', from: 0, sessionId: 'S2', fresh: true } }, () => undefined);
    await tick();
    await there.rename(dirty);
    expect(local.mock.calls[0]![2]).toBe('fix login now please');
    expect(claudeRename.mock.calls[0]![2]).toBe('fix login now please');
    // Nothing left to name the session after cleaning: refused, nothing written.
    await expect(here.rename(String.fromCharCode(0x200b, 0x0a))).rejects.toThrow('Give the session a name');
    expect(local).toHaveBeenCalledTimes(1);
    await here.stop();
    await there.stop();
  });

  it('a title that a session with no transcript keeps is the cleaned one', async () => {
    const sdk = fakeSdk();
    const rename = vi.fn(async (_id: string, _cwd: string, _title: string) => rename.mock.calls.length > 1);
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(rename), statusDelayMs: 0 });
    await adapter.start({ cwd: '/r' }, () => undefined);
    await tick();
    await adapter.rename(`early${String.fromCharCode(0x0a)}name`);
    adapter.send('hello');
    sdk.state.push(result);
    await tick();
    await tick();
    expect(rename.mock.calls.map((c) => c[2])).toEqual(['early name', 'early name']);
    await adapter.stop();
  });

  it('a helper too old to rename is reported as such, not as a missing session', async () => {
    const sdk = fakeSdk();
    const claudeRename = vi.fn(async () => {
      throw new BrokerError('refused', HELPER_TOO_OLD_TO_RENAME);
    });
    const client = { remote: true, claudeRename, setSession: async () => undefined, stop: vi.fn() } as never;
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
    await adapter.start({ cwd: '/srv/x', broker: { client, id: 'a', from: 0, sessionId: 'S4', fresh: true } }, () => undefined);
    await tick();
    await expect(adapter.rename('t')).rejects.toThrow(/update the remote helper by reconnecting/);
    await adapter.stop();
  });

  it('a session with no transcript yet keeps the latest title and writes it when the turn ends', async () => {
    const sdk = fakeSdk();
    const answers = [false, false, true];
    const rename = vi.fn(async (_id: string, _cwd: string, _title: string) => answers.shift() ?? true);
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(rename), statusDelayMs: 0 });
    await adapter.start({ cwd: '/r' }, (e) => events.push(e));
    await tick();
    await adapter.rename('first');
    await adapter.rename('second');
    expect(events.filter((e) => e.type === 'notice' && e.code === 'rename')).toHaveLength(2);
    adapter.send('hello');
    sdk.state.push(result);
    await tick();
    await tick();
    expect(rename).toHaveBeenCalledTimes(3);
    expect(rename.mock.calls.at(-1)).toEqual([expect.any(String), '/r', 'second']);
    // Written: a later turn writes nothing more.
    adapter.send('again');
    sdk.state.push(result);
    await tick();
    await tick();
    expect(rename).toHaveBeenCalledTimes(3);
    await adapter.stop();
  });

  it('a pending title that then fails to write says so once', async () => {
    const sdk = fakeSdk();
    const answers: Array<boolean | Error> = [false, new Error('disk full')];
    const rename = vi.fn(async () => {
      const a = answers.shift() ?? true;
      if (a instanceof Error) throw a;
      return a;
    });
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions: sessionsWith(rename), statusDelayMs: 0 });
    await adapter.start({ cwd: '/r' }, (e) => events.push(e));
    await tick();
    await adapter.rename('t');
    adapter.send('hello');
    sdk.state.push(result);
    await tick();
    await tick();
    const warns = events.filter((e) => e.type === 'notice' && e.code === 'rename' && e.level === 'warn');
    expect(warns).toEqual([expect.objectContaining({ text: expect.stringMatching(/disk full/) })]);
    await adapter.stop();
  });
});

describe('ClaudeMapper', () => {
  it('forgets finished tools at the end of a turn', () => {
    const m = new ClaudeMapper();
    const content = [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }];
    m.map({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm', content } } as never);
    m.map({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } } as never);
    m.endTurn();
    expect(m.size()).toBe(0);
  });

  const map = (mapper: ClaudeMapper, m: unknown) => mapper.map(m as never).events;
  const stream = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event });

  it('keeps one message id across the stream and the final per-block messages', () => {
    const m = new ClaudeMapper();
    map(m, stream({ type: 'message_start', message: { id: 'msg' } }));
    map(m, stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }));
    map(m, stream({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }));
    expect(map(m, stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } }))).toEqual([
      { type: 'delta', itemId: 'msg:1', channel: 'text', text: 'Hi' },
    ]);
    const final = (block: unknown) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg', content: [block] } });
    expect(map(m, final({ type: 'thinking', thinking: 't' }))).toMatchObject([{ item: { id: 'msg:0', kind: 'reasoning' } }]);
    expect(map(m, final({ type: 'text', text: 'Hi' }))).toMatchObject([{ item: { id: 'msg:1', output: 'Hi', status: 'completed' } }]);
  });

  it('runs a tool item through its lifecycle with paths, nesting subagent children', () => {
    const m = new ClaudeMapper();
    const use = (id: string, name: string, input: unknown, parent: string | null) => ({
      type: 'assistant',
      parent_tool_use_id: parent,
      message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });
    expect(map(m, use('task', 'Task', { description: 'dig', subagent_type: 'x' }, null))).toMatchObject([
      { item: { kind: 'subagent', title: 'dig' } },
    ]);
    expect(map(m, use('ed', 'Edit', { file_path: '/r/a' }, 'task'))).toMatchObject([
      { item: { kind: 'file-change', parentId: 'task', paths: ['/r/a'], status: 'running' } },
    ]);
    const result = { type: 'user', parent_tool_use_id: 'task', message: { content: [{ type: 'tool_result', tool_use_id: 'ed', content: 'boom', is_error: true }] } };
    expect(map(m, result)).toMatchObject([{ item: { id: 'ed', status: 'failed', output: 'boom' } }]);
  });

  describe('background subagents', () => {
    const launch = (input: Record<string, unknown> = {}) => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm-bg', content: [{ type: 'tool_use', id: 'bg', name: 'Agent', input: { description: 'dig', prompt: 'find it', subagent_type: 'x', ...input } }] },
    });
    const result = (extra: Record<string, unknown> = {}, block: Record<string, unknown> = {}) => ({
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'Async agent launched', ...block }] },
      ...extra,
    });
    const task = (subtype: string, more: Record<string, unknown>) => ({ type: 'system', subtype, task_id: 'T1', tool_use_id: 'bg', ...more });
    const last = (events: AgentEvent[]) => (events.at(-1) as Extract<AgentEvent, { type: 'item' }>).item;

    it('carries the prompt as the input and the asked-for background flag', () => {
      const m = new ClaudeMapper();
      expect(last(map(m, launch({ run_in_background: true })))).toMatchObject({
        kind: 'subagent',
        title: 'dig',
        input: 'find it',
        meta: { subagentType: 'x', background: true },
      });
      expect(last(map(new ClaudeMapper(), launch())).meta).toEqual({ subagentType: 'x' });
    });

    it('keeps a background subagent running past its launch notice, until its task reports the end', () => {
      const m = new ClaudeMapper();
      map(m, launch({ run_in_background: true }));
      // The notice changes nothing: no event, the item stays running without the notice as its output.
      expect(map(m, result({ tool_use_result: { status: 'async_launched', agentId: 'a' } }))).toEqual([]);
      m.endTurn();
      expect(last(map(m, task('task_progress', { last_tool_name: 'Read', usage: { total_tokens: 1200, tool_uses: 2, duration_ms: 9000 } })))).toMatchObject({
        status: 'running',
        meta: { background: true, lastTool: 'Read', tokens: 1200, durationMs: 9000 },
      });
      const done = last(map(m, task('task_notification', { status: 'completed', summary: 'found it', usage: { total_tokens: 3000, tool_uses: 5, duration_ms: 20000 } })));
      expect(done).toMatchObject({ status: 'completed', output: 'found it', meta: { background: true, tokens: 3000, durationMs: 20000 } });
      // A frame that trails the end changes nothing.
      expect(map(m, task('task_progress', { last_tool_name: 'Bash', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 } }))).toEqual([]);
    });

    it('learns the background from the launch result alone, and from the task alone', () => {
      const byResult = new ClaudeMapper();
      map(byResult, launch());
      expect(last(map(byResult, result({ tool_use_result: { status: 'async_launched' } })))).toMatchObject({ status: 'running', meta: { background: true } });

      const byTask = new ClaudeMapper();
      map(byTask, launch());
      expect(last(map(byTask, task('task_started', { is_backgrounded: true })))).toMatchObject({ status: 'running', meta: { background: true } });
      expect(map(byTask, result())).toEqual([]);
    });

    it('takes back a completion that was the launch notice when the task says so afterwards', () => {
      const m = new ClaudeMapper();
      map(m, launch());
      map(m, task('task_started', { is_backgrounded: false }));
      expect(last(map(m, result()))).toMatchObject({ status: 'completed', output: 'Async agent launched' });
      // Moved to the background mid-run: only the task id names it.
      expect(last(map(m, { type: 'system', subtype: 'task_updated', task_id: 'T1', patch: { is_backgrounded: true } }))).toMatchObject({
        status: 'running',
        output: '',
        meta: { background: true },
      });
      expect(last(map(m, task('task_notification', { status: 'stopped', summary: 'stopped' })))).toMatchObject({ status: 'interrupted' });
    });

    it('completes a subagent that asked for the background but ran in the foreground', () => {
      const m = new ClaudeMapper();
      map(m, launch({ run_in_background: true }));
      expect(last(map(m, task('task_started', { is_backgrounded: false }))).meta).toEqual({ subagentType: 'x' });
      expect(last(map(m, result({}, { content: 'the answer' })))).toMatchObject({ status: 'completed', output: 'the answer' });

      // No task report at all, but the result says it is the real one.
      const m2 = new ClaudeMapper();
      map(m2, launch({ run_in_background: true }));
      expect(last(map(m2, result({ tool_use_result: { status: 'completed' } }, { content: 'the answer' })))).toMatchObject({ status: 'completed', output: 'the answer' });
    });

    it('fails or declines a background launch that never started', () => {
      const m = new ClaudeMapper();
      map(m, launch({ run_in_background: true }));
      expect(last(map(m, result({}, { content: 'no such agent', is_error: true })))).toMatchObject({ status: 'failed', output: 'no such agent' });
      const d = new ClaudeMapper();
      map(d, launch({ run_in_background: true }));
      d.markDeclined('bg');
      expect(last(map(d, result()))).toMatchObject({ status: 'declined' });
    });

    it('leaves a foreground subagent and a background command as they were', () => {
      const m = new ClaudeMapper();
      map(m, launch());
      expect(last(map(m, result({}, { content: 'the answer' })))).toMatchObject({ status: 'completed', output: 'the answer' });
      expect(last(map(m, result({}, { content: 'the answer' }))).meta).toEqual({ subagentType: 'x' });
      const sh = { type: 'assistant', parent_tool_use_id: null, message: { id: 'm-sh', content: [{ type: 'tool_use', id: 'sh', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }] } };
      map(m, sh);
      const shResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sh', content: 'started' }] } };
      expect(last(map(m, shResult))).toMatchObject({ id: 'sh', status: 'completed', output: 'started' });
    });
  });

  it('maps plan, reset and unknown types', () => {
    const m = new ClaudeMapper();
    const todo = { type: 'assistant', parent_tool_use_id: null, message: { id: 'p', content: [{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'in_progress' }] } }] } };
    expect(map(m, todo)).toEqual([{ type: 'plan', steps: [{ text: 'a', status: 'active' }] }]);
    expect(map(m, { type: 'conversation_reset' })).toEqual([{ type: 'reset' }]);
    expect(m.map({ type: 'prompt_suggestion' } as never)).toEqual({ events: [], mapped: false });
  });
});

describe("the host's own Claude CLI (none is shipped)", () => {
  it('names the bare executable to the SDK, which never runs it (the broker spawns the binary)', async () => {
    const { state, adapter } = await started();
    // Without a path the SDK looks for its own platform package, which the app does not ship, and throws.
    expect(state.options!.pathToClaudeCodeExecutable).toBe('claude');
    expect(CLAUDE_EXECUTABLE).not.toMatch(/\.(c|m)?js$|\.tsx?$|\.jsx$/);
    expect(typeof state.options!.spawnClaudeCodeProcess).toBe('function');
    await adapter.stop();
  });

  const probe = (version: () => Promise<string>, auth: () => Promise<boolean | null> = async () => true) =>
    new ClaudeAdapter({ queryFn: fakeSdk().queryFn, version, auth }).probe();

  it("is available on this computer only with a CLI on the PATH at least the SDK's floor", async () => {
    expect(await probe(async () => `${CLAUDE_MIN_VERSION} (Claude Code)`)).toEqual({ available: true, version: `${CLAUDE_MIN_VERSION} (Claude Code)` });
    expect(await probe(async () => '99.0.0 (Claude Code)')).toMatchObject({ available: true });
    expect(await probe(async () => Promise.reject(new Error('spawn claude ENOENT')))).toEqual({
      available: false,
      reason: 'claude was not found on PATH',
    });
    expect(await probe(async () => '2.0.0 (Claude Code)')).toEqual({
      available: false,
      version: '2.0.0 (Claude Code)',
      reason: `Claude Code ${CLAUDE_MIN_VERSION} or newer is required`,
    });
    expect(await probe(async () => '')).toEqual({ available: false, reason: `Claude Code ${CLAUDE_MIN_VERSION} or newer is required` });
  });

  it("says 'SDK not installed' (never 'not found on PATH') until Anthropic's SDK is in the app's profile, and asks the CLI nothing", async () => {
    let asked = 0;
    const version = async () => {
      asked++;
      return Promise.reject(new Error('spawn claude ENOENT'));
    };
    const adapter = (sdk: ClaudeSdkState) => new ClaudeAdapter({ queryFn: fakeSdk().queryFn, version, auth: async () => true, sdkState: () => sdk });
    expect(await adapter({ status: 'missing' }).probe()).toEqual({ available: false, reason: 'SDK not installed', sdk: { status: 'missing' } });
    expect(await adapter({ status: 'declined' }).probe()).toMatchObject({ available: false, sdk: { status: 'declined' } });
    const failed = await adapter({ status: 'failed', kind: 'integrity', detail: '' }).probe();
    expect(failed.reason).toContain('SDK not installed');
    expect(failed.reason).toContain('checksum');
    expect(asked).toBe(0);
    // Installed: the CLI's own checks as before.
    expect(await adapter({ status: 'installed' }).probe()).toEqual({ available: false, reason: 'claude was not found on PATH' });
  });

  it('checks the sign-in only for a CLI that may run', async () => {
    let asked = 0;
    const auth = async () => {
      asked++;
      return false;
    };
    expect(await probe(async () => '1.0.0', auth)).toMatchObject({ available: false, reason: expect.stringContaining('or newer') });
    expect(asked).toBe(0);
    expect(await probe(async () => CLAUDE_MIN_VERSION, auth)).toMatchObject({ available: false, reason: expect.stringContaining('signed out') });
  });
});

describe('ClaudeAdapter carried behaviour', () => {
  it('does not carry an interrupt over to a later turn', async () => {
    const { adapter, state, of } = await started();
    await adapter.interrupt();
    expect(state.interrupts).toBe(0);
    adapter.send('one');
    state.push({ type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 });
    await tick();
    expect(of('turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'ok' });
    await adapter.stop();
  });

  it('does not latch an interrupt from cancelling a request of no running turn', async () => {
    const { adapter, state, of, ask } = await started();
    ask('Bash', { command: 'ls' });
    adapter.approve(of('approval')[0]!.requestId, 'cancel');
    state.push({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'x' }] }, parent_tool_use_id: null });
    state.push({ type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 });
    await tick();
    expect(of('turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'ok' });
    await adapter.stop();
  });

  it('reports signed out in the probe and in the session', async () => {
    const adapter = new ClaudeAdapter({ queryFn: fakeSdk().queryFn, auth: async () => false, statusDelayMs: 0 });
    const events: AgentEvent[] = [];
    await adapter.start({ cwd: '/r' }, (e) => events.push(e));
    await tick();
    expect(events.find((e) => e.type === 'notice' && e.code === 'signed-out')).toBeDefined();
    expect(await adapter.probe()).toMatchObject({ available: false, reason: expect.stringContaining('signed out') });
    await adapter.stop();
  });
});

describe('rejectedMcpServers', () => {
  it('lists user-rejected servers by name from the settings and state files, in setup too', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ac-rej-')));
    try {
      const config = join(base, 'config');
      const root = join(base, 'root');
      mkdirSync(config);
      mkdirSync(join(root, '.claude'), { recursive: true });
      writeFileSync(join(config, '.claude.json'), JSON.stringify({ projects: { [root]: { disabledMcpServers: ['a'] } } }));
      writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ disabledMcpjsonServers: ['b'] }));
      expect(rejectedMcpServers(root, { CLAUDE_CONFIG_DIR: config })).toEqual(['a', 'b']);
      vi.stubEnv('CLAUDE_CONFIG_DIR', config);
      const events: AgentEvent[] = [];
      const adapter = new ClaudeAdapter({ queryFn: fakeSdk().queryFn, statusDelayMs: 0 });
      await adapter.start({ cwd: root }, (e) => events.push(e));
      const session = events.filter((e) => e.type === 'session').at(-1)!;
      expect(session.type === 'session' && session.setup.notLoaded).toEqual([
        'MCP server a: rejected in your settings',
        'MCP server b: rejected in your settings',
      ]);
      await adapter.stop();
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('ClaudeAdapter permission mode', () => {
  const status = (mode: string) => ({ type: 'system', subtype: 'status', status: null, permissionMode: mode });
  const permSetting = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings.find((st) => st.id === 'permissionMode')!;

  it.each(['dontAsk', 'acceptEdits', 'auto', 'plan'] as const)('applies %s at start with the SDK control, after starting in default', async (mode) => {
    const { state, adapter, events, of } = await started({}, { permissions: { permissionMode: mode } });
    // The binary starts in the asking mode (the helper's argv); the requested mode is set after.
    expect(state.options).toMatchObject({ permissionMode: 'default' });
    expect(state.options).not.toHaveProperty('allowDangerouslySkipPermissions');
    expect(state.modes).toEqual([mode]);
    expect(of('session').at(-1)!.setup.permissionMode).toBe(mode);
    expect(permSetting(events).current).toBe(mode);
    expect(permSetting(events).choices.map((c) => c.id)).toEqual(['default', 'dontAsk', 'acceptEdits', 'auto', 'plan']);
    // The harness reporting the mode asked for is fine.
    state.push(status(mode));
    await tick();
    expect(of('status')).toEqual([]);
    await adapter.stop();
  });

  it('a Claude that refuses Auto at start (a binary or an account without it) starts at Ask, with a notice; it never fails the start', async () => {
    const { state, adapter, events, of } = await started({}, { permissions: { permissionMode: 'auto' } }, (st) => st.refuse.add('auto'));
    expect(state.modes).toEqual(['auto']);
    expect(permSetting(events).current).toBe('default');
    expect(of('session').at(-1)!.setup.permissionMode).toBe('default');
    expect(of('notice').filter((n) => n.code === 'permission-mode')).toEqual([
      expect.objectContaining({ level: 'warn', text: 'Claude did not take the Auto mode (Cannot set permission mode to auto): this session asks before tools that are not already allowed (Ask).' }),
    ]);
    expect(of('status')).toEqual([]);
    // The mode it runs in is the one shown: a report of the refused mode afterwards ends the session.
    state.push(status('auto'));
    await tick();
    expect(of('status').at(-1)).toMatchObject({ state: 'ended' });
    await adapter.stop();
  });

  it('a Claude that answers Auto with the asking mode is adopted at Ask, with a notice', async () => {
    const { adapter, events } = await started({}, { permissions: { permissionMode: 'auto' } }, (st) => (st.answer = 'default'));
    expect(permSetting(events).current).toBe('default');
    expect(events.some((e) => e.type === 'notice' && e.code === 'permission-mode' && /"auto" was not applied/.test(e.text))).toBe(true);
    await adapter.stop();
  });

  it('a pick Claude refuses in a running session is thrown to the picker, and the mode stays', async () => {
    const { state, adapter, events, of } = await started();
    state.refuse.add('auto');
    await expect(adapter.setSetting('permissionMode', 'auto')).rejects.toThrow(/Cannot set permission mode to auto/);
    expect(permSetting(events).current).toBe('default');
    expect(of('status')).toEqual([]);
    await adapter.stop();
  });

  it('sends nothing for the default mode', async () => {
    const { state, adapter, events } = await started();
    expect(state.modes).toEqual([]);
    expect(permSetting(events).current).toBe('default');
    await adapter.stop();
  });

  it('changes the mode of the running session and accepts the new mode in flight', async () => {
    const { state, adapter, events, of } = await started();
    await adapter.setSetting('permissionMode', 'acceptEdits');
    expect(state.modes).toEqual(['acceptEdits']);
    expect(permSetting(events).current).toBe('acceptEdits');
    state.push(status('acceptEdits'));
    await tick();
    expect(of('status')).toEqual([]);
    await adapter.setSetting('permissionMode', 'default');
    expect(state.modes).toEqual(['acceptEdits', 'default']);
    await expect(adapter.setSetting('permissionMode', 'delegate')).rejects.toThrow(/not on offer/);
    await adapter.stop();
  });

  it('fails closed: a mode other than the one asked for ends the session', async () => {
    const { state, adapter, of } = await started({}, { permissions: { permissionMode: 'acceptEdits' } });
    state.push(status('bypassPermissions'));
    await tick();
    expect(of('error').at(-1)!.message).toMatch(/reported permission mode "bypassPermissions", not "acceptEdits"/);
    expect(of('status').at(-1)).toMatchObject({ state: 'ended' });
    await adapter.stop();
  });

  it('fails closed when the harness answers a change with another mode', async () => {
    const { state, adapter, of } = await started();
    state.answer = 'bypassPermissions';
    await expect(adapter.setSetting('permissionMode', 'auto')).rejects.toThrow(/bypassPermissions/);
    expect(of('status').at(-1)).toMatchObject({ state: 'ended' });
    await adapter.stop();
  });

  it('adopts a fall back to asking (default) with a notice instead of ending', async () => {
    const { state, adapter, events, of } = await started({}, { permissions: { permissionMode: 'plan' } });
    state.push(status('default'));
    await tick();
    expect(of('status')).toEqual([]);
    expect(permSetting(events).current).toBe('default');
    expect(of('notice').some((n) => n.code === 'permission-mode')).toBe(true);
    await adapter.stop();
  });

  it('refuses a start whose binary reports another mode', async () => {
    const sdk = fakeSdk({ current_permission_mode: 'acceptEdits' });
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
    await expect(adapter.start({ cwd: '/r' }, () => {})).rejects.toThrow(/permission mode "acceptEdits"/);
    await adapter.stop();
  });

  it('offers bypass only in a binary started allowing it', async () => {
    const plain = await started();
    expect(permSetting(plain.events).choices.map((c) => c.id)).not.toContain('bypassPermissions');
    expect(permSetting(plain.events).note).toBe(BYPASS_NEEDS_START);
    await expect(plain.adapter.setSetting('permissionMode', 'bypassPermissions')).rejects.toThrow(/started in that mode/);
    expect(plain.state.modes).toEqual([]);
    await plain.adapter.stop();

    const bypass = await started({}, { permissions: { permissionMode: 'bypassPermissions' } });
    expect(bypass.state.options).toMatchObject({ permissionMode: 'default', allowDangerouslySkipPermissions: true });
    expect(bypass.state.modes).toEqual(['bypassPermissions']);
    const choice = permSetting(bypass.events).choices.find((c) => c.id === 'bypassPermissions')!;
    expect(choice.tone).toBe('danger');
    await bypass.adapter.stop();
  });

  it('over a broker, bypass follows what the helper started the binary with', async () => {
    const client = { stop: vi.fn() } as never;
    const no = await started({}, { permissions: { permissionMode: 'bypassPermissions' }, broker: { client, id: 'a', from: 0, sessionId: 's' } });
    // The helper did not allow it: the session asks instead, and says so.
    expect(no.state.modes).toEqual([]);
    expect(no.of('notice').some((n) => n.code === 'permission-mode' && /asks instead/.test(n.text))).toBe(true);
    expect(no.state.options).not.toHaveProperty('allowDangerouslySkipPermissions');
    await no.adapter.stop();
    const yes = await started({}, {
      permissions: { permissionMode: 'bypassPermissions' },
      broker: { client, id: 'a', from: 0, sessionId: 's', allowBypass: true },
    });
    expect(yes.state.modes).toEqual(['bypassPermissions']);
    await yes.adapter.stop();
  });

  it('a reattach keeps the mode the binary reports and applies nothing, even with another one asked for', async () => {
    const client = { stop: vi.fn() } as never;
    const t = await started({ current_permission_mode: 'acceptEdits' }, {
      permissions: { permissionMode: 'auto' },
      broker: { client, id: 'a', from: 5, sessionId: 's', fresh: false },
    });
    expect(t.state.modes).toEqual([]);
    expect(permSetting(t.events).current).toBe('acceptEdits');
    expect(t.of('session').at(-1)!.setup.permissionMode).toBe('acceptEdits');
    await t.adapter.stop();
    // A mode the pane does not offer is refused even on a reattach; bypass only from a binary started for it.
    for (const [mode, allowBypass] of [['delegate', false], ['bypassPermissions', false]] as const) {
      const sdk = fakeSdk({ current_permission_mode: mode });
      const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
      await expect(
        adapter.start({ cwd: '/r', broker: { client, id: 'a', from: 5, sessionId: 's', fresh: false, allowBypass } }, () => {}),
      ).rejects.toThrow(new RegExp(mode));
      await adapter.stop();
    }
  });

  it('the first view of a launch is held to the launch mode, whatever sequence it attaches from', async () => {
    const client = { stop: vi.fn() } as never;
    // No fresh marker (or true) is a launch: a non-launch mode is refused, not adopted.
    for (const broker of [{ client, id: 'a', from: 5, sessionId: 's' }, { client, id: 'a', from: 0, sessionId: 's', fresh: true }]) {
      const sdk = fakeSdk({ current_permission_mode: 'acceptEdits' });
      const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
      await expect(adapter.start({ cwd: '/r', broker }, () => {})).rejects.toThrow(/acceptEdits/);
      await adapter.stop();
    }
    const t = await started({}, { permissions: { permissionMode: 'auto' }, broker: { client, id: 'a', from: 0, sessionId: 's', fresh: true } });
    expect(t.state.modes).toEqual(['auto']);
    await t.adapter.stop();
  });

  it('a remote resume replays the host\'s history and keeps the same mode rules: a launch applies its mode, a reattach none', async () => {
    const claudeHistory = vi.fn(async () => ({
      messages: [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'on the host' }, parent_tool_use_id: null }],
      total: 1,
    }));
    const client = { remote: true, claudeHistory, setSession: async () => undefined, stop: vi.fn() } as never;
    // Resumed from the launcher's list: a launch, held to the mode main chose for it.
    const launch = await started({}, {
      resume: 'OLD-12345',
      permissions: { permissionMode: 'acceptEdits' },
      broker: { client, id: 'a', from: 0, sessionId: 'OLD-12345', fresh: true },
    });
    expect(claudeHistory).toHaveBeenCalledWith('/r', 'OLD-12345');
    // The stored uuid is the row's rewind point.
    expect(launch.of('user')).toEqual([{ type: 'user', text: 'on the host', point: 'u1' }]);
    expect(launch.state.modes).toEqual(['acceptEdits']);
    expect(launch.state.options).not.toHaveProperty('allowDangerouslySkipPermissions');
    await launch.adapter.stop();
    // A reattach to it (restorePermissions in main): keeps what the binary reports, applies nothing, never bypass.
    const reattach = await started({ current_permission_mode: 'acceptEdits' }, {
      resume: 'OLD-12345',
      permissions: { permissionMode: 'auto' },
      broker: { client, id: 'a', from: 5, sessionId: 'OLD-12345', fresh: false },
    });
    expect(reattach.state.modes).toEqual([]);
    expect(permSetting(reattach.events).current).toBe('acceptEdits');
    await reattach.adapter.stop();
  });

  it('approving a plan may return Claude to the mode chosen before plan mode, without ending the session', async () => {
    const { state, adapter, events } = await started({}, { permissions: { permissionMode: 'auto' } });
    await adapter.setSetting('permissionMode', 'plan');
    state.push(status('auto'));
    await tick();
    expect(events.some((e) => e.type === 'status' && e.state === 'ended')).toBe(false);
    expect(permSetting(events).current).toBe('auto');
    // Another mode is still a violation.
    await adapter.setSetting('permissionMode', 'plan');
    state.push(status('acceptEdits'));
    await tick();
    expect(events.some((e) => e.type === 'status' && e.state === 'ended')).toBe(true);
    await adapter.stop();
  });

  it('a refused change leaves the mode as it was', async () => {
    const { state, adapter, events } = await started();
    state.refuse.add('auto');
    await expect(adapter.setSetting('permissionMode', 'auto')).rejects.toThrow(/Cannot set/);
    expect(permSetting(events).current).toBe('default');
    // A late report of the refused mode is a violation.
    state.push(status('auto'));
    await tick();
    expect(events.some((e) => e.type === 'status' && e.state === 'ended')).toBe(true);
    await adapter.stop();
  });
});

describe('ClaudeAdapter output style, advisor and auto-compact: flag layer only', () => {
  const settingOf = (events: AgentEvent[], id: string) =>
    events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)?.settings.find((st) => st.id === id);
  const initMsg = { type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5', permissionMode: 'default', skills: [], plugins: [], terminal_slash_commands: [] };
  const result = { type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 };
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await tick();
  };
  const STYLES = { output_style: 'default', available_output_styles: ['default', 'Concise', 'Explanatory'] };

  it("offers the binary's output styles and sends a pick to the flag layer, never a settings file", async () => {
    const t = await started(STYLES);
    const style = settingOf(t.events, 'outputStyle')!;
    expect(style.choices.map((c) => c.id)).toEqual(['default', 'Concise', 'Explanatory']);
    expect(style.current).toBe('default');
    await t.adapter.setSetting('outputStyle', 'Concise');
    expect(t.state.flags).toEqual([{ outputStyle: 'Concise' }]);
    expect(settingOf(t.events, 'outputStyle')!.current).toBe('Concise');
    // The binary would store any name: only a listed one is sent.
    await expect(t.adapter.setSetting('outputStyle', 'No Such Style')).rejects.toThrow(/not on offer/);
    expect(t.state.flags).toHaveLength(1);
    await t.adapter.stop();
  });

  it('takes a pick the binary refused back', async () => {
    const t = await started(STYLES);
    t.state.flagGate = async () => {
      throw new Error('refused');
    };
    await expect(t.adapter.setSetting('outputStyle', 'Explanatory')).rejects.toThrow(/refused/);
    expect(settingOf(t.events, 'outputStyle')!.current).toBe('default');
    await t.adapter.stop();
  });

  it('offers no style, advisor or auto-compact picker when the binary lists none', async () => {
    const t = await started();
    expect(['outputStyle', 'advisor', 'autoCompact'].map((id) => settingOf(t.events, id))).toEqual([undefined, undefined, undefined]);
    await t.adapter.stop();
  });

  it('offers the advisor from its own command list once the binary lists /advisor, and withdraws it with the command', async () => {
    const t = await started({}, {}, (s) => {
      s.commands = [{ name: 'advisor', description: '', argumentHint: '[opus|sonnet|off]' }];
    });
    expect(settingOf(t.events, 'advisor')).toBeUndefined();
    t.state.push(initMsg);
    await settle();
    const advisor = settingOf(t.events, 'advisor')!;
    expect(advisor.choices.map((c) => c.id)).toEqual(['opus', 'sonnet', 'off']);
    expect(advisor.current).toBe('off');
    await t.adapter.setSetting('advisor', 'opus');
    await t.adapter.setSetting('advisor', 'off');
    expect(t.state.flags).toEqual([{ advisorModel: 'opus' }, { advisorModel: null }]);
    t.state.push({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'review', description: '' }] });
    await settle();
    expect(settingOf(t.events, 'advisor')).toBeUndefined();
    await expect(t.adapter.setSetting('advisor', 'opus')).rejects.toThrow(/not on offer/);
    await t.adapter.stop();
  });

  it('names the advisor clearing choice after an advisor in your settings', async () => {
    const t = await started({ commands: [{ name: 'advisor', argumentHint: '[opus|off]' }] }, {}, (s) => {
      s.settingsAnswer = { applied: {}, sources: [{ source: 'userSettings', settings: { advisorModel: 'opus' } }] };
    });
    await settle();
    const advisor = settingOf(t.events, 'advisor')!;
    expect(advisor.choices.at(-1)).toEqual({ id: 'settings', label: 'opus (your settings)' });
    expect(advisor.current).toBe('settings');
    await t.adapter.stop();
  });

  it('sends an auto-compact size to the flag layer and reports after the next turn that Claude did not use it', async () => {
    const t = await started({ commands: [{ name: 'autocompact', argumentHint: '[auto|<tokens>]' }] });
    const ac = settingOf(t.events, 'autoCompact')!;
    expect(ac.choices.map((c) => c.id)).toEqual(['settings', '100000', '200000', '500000']);
    expect(ac.current).toBe('settings');
    t.adapter.send('one'); // a turn running at the pick is not checked
    await t.adapter.setSetting('autoCompact', '200000');
    expect(t.state.flags).toEqual([{ autoCompactWindow: 200000 }]);
    t.state.context = { rawMaxTokens: 1_000_000, autocompactSource: 'model-default' };
    const warned = () => t.of('notice').filter((n) => n.code === 'auto-compact');
    t.state.push(result);
    await settle();
    expect(warned()).toHaveLength(0);
    t.adapter.send('two');
    t.state.push(result);
    await settle();
    expect(warned()).toHaveLength(1);
    expect(warned()[0]!.text).toMatch(/200K.*1M/);
    t.adapter.send('three');
    t.state.push(result);
    await settle();
    expect(warned()).toHaveLength(1);
    await t.adapter.setSetting('autoCompact', 'settings');
    expect(t.state.flags.at(-1)).toEqual({ autoCompactWindow: null });
    await t.adapter.stop();
  });

  it('says nothing when Claude reports the chosen size from settings', async () => {
    const t = await started({ commands: [{ name: 'autocompact' }] });
    await t.adapter.setSetting('autoCompact', '100000');
    t.state.context = { rawMaxTokens: 100_000, autocompactSource: 'settings' };
    t.adapter.send('go');
    t.state.push(result);
    await settle();
    expect(t.of('notice').filter((n) => n.code === 'auto-compact')).toHaveLength(0);
    await t.adapter.stop();
  });

  it('a reattached view shows what an earlier view set in the flag layer', async () => {
    const client = { stop: vi.fn() } as never;
    const t = await started(
      { ...STYLES, commands: [{ name: 'autocompact' }] },
      { broker: { client, id: 'a', from: 5, sessionId: 's', fresh: false } },
      (s) => {
        s.settingsAnswer = { applied: {}, sources: [{ source: 'flagSettings', settings: { outputStyle: 'Concise', autoCompactWindow: 500000 } }] };
      },
    );
    await settle();
    expect(settingOf(t.events, 'outputStyle')!.current).toBe('Concise');
    expect(settingOf(t.events, 'autoCompact')!.current).toBe('500000');
    expect(t.state.flags).toEqual([]);
    await t.adapter.stop();
  });

  it('a fresh view does not adopt the flag layer', async () => {
    const t = await started(STYLES, {}, (s) => {
      s.settingsAnswer = { applied: {}, sources: [{ source: 'flagSettings', settings: { outputStyle: 'Concise' } }] };
    });
    await settle();
    expect(settingOf(t.events, 'outputStyle')!.current).toBe('default');
    await t.adapter.stop();
  });
});

describe('ClaudeAdapter refusals, lost writes and the re-listed commands', () => {
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await tick();
  };

  it('keeps hiding terminal-bound commands when the binary re-lists its commands', () => {
    const mapper = new ClaudeMapper();
    mapper.map({ type: 'system', subtype: 'init', terminal_slash_commands: ['statusline'], permissionMode: 'default' } as never);
    const out = mapper.map({
      type: 'system',
      subtype: 'commands_changed',
      commands: [{ name: 'statusline', description: '' }, { name: 'review', description: '' }, { name: 'model', description: '' }],
    } as never);
    const commands = out.events.find((e): e is Extract<AgentEvent, { type: 'commands' }> => e.type === 'commands')!.commands;
    expect(commands.map((c) => c.name)).toEqual(['review']);
    expect(out.commands?.map((c) => c.name)).toEqual(['statusline', 'review', 'model']);
  });

  it('tells why a turn was refused, with the fallback the session now uses', async () => {
    const t = await started();
    t.state.push({
      type: 'system',
      subtype: 'model_refusal_fallback',
      trigger: 'refusal',
      direction: 'retry',
      scope: 'session',
      original_model: 'claude-opus-5-5',
      fallback_model: 'claude-sonnet-5',
      api_refusal_category: 'cyber',
      api_refusal_explanation: 'Not something I can help with.',
      content: 'x',
      uuid: 'u1',
      session_id: 's',
    });
    await settle();
    const notice = t.of('notice').find((n) => n.code === 'refusal')!;
    expect(notice.level).toBe('warn');
    expect(notice.text).toBe(
      'Claude declined to answer on claude-opus-5-5 (cyber): the answer was retried on claude-sonnet-5, which this session uses from now on. Not something I can help with.',
    );
    expect(t.of('session').at(-1)!.model).toBe('claude-sonnet-5');
    await t.adapter.stop();
  });

  it('a fallback for a subagent only leaves the session model alone; a refusal with no fallback says the turn stopped', async () => {
    const t = await started();
    t.state.push({ type: 'system', subtype: 'model_refusal_fallback', scope: 'local', original_model: 'a', fallback_model: 'b', content: '', uuid: 'u', session_id: 's' });
    t.state.push({ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'a', request_id: null, content: '', uuid: 'u2', session_id: 's' });
    await settle();
    const texts = t.of('notice').filter((n) => n.code === 'refusal').map((n) => n.text);
    expect(texts).toEqual([
      'Claude declined to answer on a: the answer was retried on b for a subagent or side question only.',
      'Claude declined to answer on a, so the turn stopped (no fallback model).',
    ]);
    expect(t.of('session').some((s) => s.model === 'b')).toBe(false);
    await t.adapter.stop();
  });

  it('warns that the transcript is incomplete when Claude could not save it', () => {
    const mapper = new ClaudeMapper();
    const map = (m: Record<string, unknown>) =>
      mapper.map({ type: 'system', subtype: 'session_writes_lost', uuid: 'u', session_id: 's', ...m } as never).events;
    expect(map({ error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: ['s'] })).toEqual([
      { type: 'notice', level: 'warn', code: 'writes-lost', text: "The disk is full: Claude could not save part of this session's transcript, so resuming it may miss part of the conversation." },
    ]);
    expect(map({ error_code: 'EDQUOT', lost: ['transcript', 'global_config'], transcript_session_ids: ['old'] })[0]).toMatchObject({
      text: "The disk quota is used up: Claude could not save part of an earlier session's transcript, so resuming it may miss part of the conversation and changes to its own configuration (~/.claude.json).",
    });
    expect(map({ error_code: 'EIO', lost: ['global_config'] })[0]).toMatchObject({
      text: 'A write failed (EIO): Claude could not save changes to its own configuration (~/.claude.json).',
    });
  });
});

describe("ClaudeAdapter Don't ask mode", () => {
  it('is offered as a changed (not dangerous) mode and applied mid-session with the SDK control', async () => {
    const t = await started();
    const perm = () =>
      t.events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings.find((s) => s.id === 'permissionMode')!;
    expect(perm().choices.find((c) => c.id === 'dontAsk')).toEqual({
      id: 'dontAsk',
      label: "Don't ask",
      description: 'Never asks: tools that are not already allowed are denied',
      tone: 'changed',
    });
    await t.adapter.setSetting('permissionMode', 'dontAsk');
    expect(t.state.modes).toEqual(['dontAsk']);
    expect(perm().current).toBe('dontAsk');
    t.state.push({ type: 'system', subtype: 'status', status: null, permissionMode: 'dontAsk' });
    await tick();
    expect(t.of('status')).toEqual([]);
    await t.adapter.stop();
  });
});

describe('ClaudeAdapter: images in a prompt', () => {
  const shot = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=', name: 'shot.png' };

  it('says every session takes images', async () => {
    const { adapter } = await started();
    expect(adapter.capabilities().images).toBe(true);
    await adapter.stop();
  });

  it('sends each image as a base64 content block before the text, and text alone as before', async () => {
    const { adapter, state } = await started();
    adapter.send('what is this?', [shot]);
    const first = await state.prompt![Symbol.asyncIterator]().next();
    expect(first.value!.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'what is this?' },
    ]);
    expect(promptContent('plain')).toBe('plain');
    expect(promptContent('plain', [])).toBe('plain');
    await adapter.stop();
  });

  it('steers images into the running turn the same way', async () => {
    const { adapter, state } = await started();
    adapter.send('go');
    await adapter.steer!('and this', [shot]);
    const it = state.prompt![Symbol.asyncIterator]();
    await it.next();
    const second = await it.next();
    expect(second.value).toMatchObject({ priority: 'next', message: { content: [{ type: 'image' }, { type: 'text', text: 'and this' }] } });
    await adapter.stop();
  });
});

describe('ClaudeAdapter fork and per-subagent stop', () => {
  const agentUse = (id: string, extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Agent', input: { description: `dig ${id}`, prompt: 'p', ...extra } }] },
  });
  const taskStarted = (task: string, toolUse: string, backgrounded = true) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: task,
    tool_use_id: toolUse,
    description: 'd',
    is_backgrounded: backgrounded,
  });

  it('declares its own per-task stop to the binary, and offers it', async () => {
    const t = await started();
    expect(t.state.options).toMatchObject({ perTaskStopAffordance: true });
    expect(t.adapter.capabilities()).toMatchObject({ fork: true, stopSubagent: true });
    await t.adapter.stop();
  });

  it("stops one running subagent with stopTask of its own task, and refuses one it cannot name", async () => {
    const t = await started();
    t.adapter.send('go');
    t.state.push(agentUse('A', { run_in_background: true }));
    t.state.push(taskStarted('T-A', 'A'));
    t.state.push(agentUse('B'));
    await tick();
    await t.adapter.stopSubagent('A');
    expect(t.state.stopped).toEqual(['T-A']);
    // B's task was never reported: no id to stop it by.
    await expect(t.adapter.stopSubagent('B')).rejects.toThrow(/not reported its task/);
    await expect(t.adapter.stopSubagent('nope')).rejects.toThrow(/not running/);
    // A background shell with a task of its own is no subagent: not stopped from the Subagents area.
    t.state.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-S', content: [{ type: 'tool_use', id: 'S', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }] } });
    t.state.push(taskStarted('T-S', 'S'));
    await tick();
    await expect(t.adapter.stopSubagent('S')).rejects.toThrow(/not running/);
    // Once the task reported its end there is nothing to stop.
    t.state.push({ type: 'system', subtype: 'task_notification', task_id: 'T-A', tool_use_id: 'A', status: 'stopped', summary: 'stopped' });
    await tick();
    expect(t.of('item').at(-1)!.item).toMatchObject({ id: 'A', status: 'interrupted' });
    await expect(t.adapter.stopSubagent('A')).rejects.toThrow();
    // A foreground subagent whose result came back has ended, even before its task says so.
    t.state.push(agentUse('C'));
    t.state.push(taskStarted('T-C', 'C', false));
    t.state.push({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'C', content: 'done' }] } });
    await tick();
    expect(t.of('item').at(-1)!.item).toMatchObject({ id: 'C', status: 'completed' });
    await expect(t.adapter.stopSubagent('C')).rejects.toThrow(/not running/);
    expect(t.state.stopped).toEqual(['T-A']);
    await t.adapter.stop();
  });

  it('Interrupt spares a subagent the pane shows running and stops the background work it shows no Stop for', async () => {
    const t = await started();
    t.adapter.send('go');
    t.state.push(agentUse('A', { run_in_background: true }));
    t.state.push(taskStarted('T-A', 'A'));
    t.state.push({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'T-A', task_type: 'local_agent', description: 'a' },
        { task_id: 'T-W', task_type: 'local_workflow', description: 'w' },
        { task_id: 'T-X', task_type: 'local_agent', description: 'not shown' },
        { task_id: 'T-S', task_type: 'local_bash', description: 'a shell' },
        { task_id: 'T-M', task_type: 'local_workflow', description: 'a watcher', ambient: true },
      ],
    });
    await tick();
    await t.adapter.interrupt();
    await tick();
    expect(t.state.interrupts).toBe(1);
    expect(t.state.stopped.sort()).toEqual(['T-W', 'T-X']);
    await t.adapter.stop();
  });

  it('a fork names its new session, forks the source and shows the source conversation', async () => {
    const sdk = fakeSdk();
    const read: string[] = [];
    const sessions = {
      list: async () => [],
      history: async (id: string) => {
        read.push(id);
        return [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'earlier question' } }] as never;
      },
      rename: async () => true,
    };
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions, statusDelayMs: 0 });
    const client = { remote: false, setSession: async () => undefined, stop: vi.fn() } as never;
    await adapter.start({ cwd: '/r', broker: { client, id: 'a', from: 0, sessionId: 'NEW-12345', fresh: true, fork: 'SRC-12345' } }, (e) => events.push(e));
    await tick();
    expect(read).toEqual(['SRC-12345']);
    expect(events.some((e) => e.type === 'user' && e.text === 'earlier question')).toBe(true);
    expect(sdk.state.options).toMatchObject({ resume: 'SRC-12345', forkSession: true, sessionId: 'NEW-12345' });
    // The session is the new one: the source is never what this tab names.
    expect(events.filter((e) => e.type === 'session').every((e) => e.type === 'session' && e.sessionId === 'NEW-12345')).toBe(true);
    await adapter.stop();
  });

  it('a resume is never a fork, even with a fork named', async () => {
    const sdk = fakeSdk();
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
    const client = { remote: false, setSession: async () => undefined, stop: vi.fn() } as never;
    await adapter.start({ cwd: '/r', resume: 'OLD-12345', broker: { client, id: 'a', from: 5, sessionId: 'OLD-12345', fresh: false, fork: 'SRC-12345' } }, () => {});
    expect(sdk.state.options).toMatchObject({ resume: 'OLD-12345' });
    expect(sdk.state.options).not.toHaveProperty('forkSession');
    await adapter.stop();
  });
});

describe('ClaudeAdapter: a view attaching again trues up its background subagents', () => {
  const stored = [
    { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'dig in the background' } },
    {
      type: 'assistant',
      uuid: 'u2',
      parent_tool_use_id: null,
      message: { id: 'm-1', role: 'assistant', content: [{ type: 'tool_use', id: 'tuA', name: 'Agent', input: { description: 'dig', prompt: 'p', run_in_background: true } }] },
    },
    {
      type: 'user',
      uuid: 'u3',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tuA', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1 (internal ID)\nThe agent is working in the background.' }] }],
      },
    },
  ];
  const tasksChanged = (tasks: unknown[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
  async function attached(fresh: boolean, trueUpWaitMs = 60_000, fork?: string, history: unknown[] = stored) {
    const sdk = fakeSdk();
    const events: AgentEvent[] = [];
    const read: string[] = [];
    const sessions = {
      list: async () => [],
      history: async (id: string) => {
        read.push(id);
        return history as never;
      },
      rename: async () => true,
    };
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, sessions, statusDelayMs: 0, trueUpWaitMs });
    const client = { remote: false, setSession: async () => undefined, stop: vi.fn() } as never;
    const start = fork
      ? { cwd: '/r', broker: { client, id: 'b', from: 7, sessionId: 'NEW-12345', fresh, fork } }
      : { cwd: '/r', resume: 'OLD-12345', broker: { client, id: 'b', from: 7, sessionId: 'OLD-12345', fresh } };
    await adapter.start(start, (e) => events.push(e));
    await tick();
    const item = (id: string) => (events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.id === id).at(-1))?.item;
    return { ...sdk, adapter, events, item, read };
  }

  it('keeps a subagent the binary still runs running and stoppable, and ends it by its live report', async () => {
    const t = await attached(false);
    t.state.push(tasksChanged([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]));
    await tick();
    expect(t.item('tuA')).toMatchObject({ status: 'running', meta: { background: true } });
    expect(t.events.some((e) => e.type === 'item' && e.item.id === 'tuA' && e.item.status === 'interrupted')).toBe(false);
    await t.adapter.stopSubagent('tuA');
    expect(t.state.stopped).toEqual(['a1']);
    t.state.push({ type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tuA', status: 'completed', summary: 'found it' });
    await tick();
    expect(t.item('tuA')).toMatchObject({ status: 'completed', output: 'found it' });
    await t.adapter.stop();
  });

  it('shows one the binary no longer runs interrupted, and gives a live one it never saw a row of its own', async () => {
    const t = await attached(false);
    t.state.push(tasksChanged([{ task_id: 'z9', task_type: 'local_agent', description: 'older dig', subagent_type: 'Explore' }]));
    await tick();
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    expect(t.item('z9')).toMatchObject({ kind: 'subagent', title: 'older dig', status: 'running', meta: { background: true, subagentType: 'Explore' } });
    await t.adapter.stopSubagent('z9');
    expect(t.state.stopped).toEqual(['z9']);
    // Its end names a tool use this view never saw: found by its task.
    t.state.push({ type: 'system', subtype: 'task_notification', task_id: 'z9', tool_use_id: 'tuZ', status: 'failed', summary: 'no' });
    await tick();
    expect(t.item('z9')).toMatchObject({ status: 'failed', output: 'no' });
    await t.adapter.stop();
  });

  it('an older CLI that sends no set: interrupted after a short wait, never left waiting', async () => {
    const t = await attached(false, 5);
    expect(t.item('tuA')).toMatchObject({ status: 'running' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    // A later change of the set is no true-up: nothing is revived or added.
    const before = t.events.length;
    t.state.push(tasksChanged([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }, { task_id: 'z9', task_type: 'local_agent', description: 'x' }]));
    await tick();
    expect(t.events.slice(before).filter((e) => e.type === 'item')).toEqual([]);
    // Its end still reaches the row, found by the task its launch named.
    t.state.push({ type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed', summary: 'late' });
    await tick();
    expect(t.item('tuA')).toMatchObject({ status: 'completed', output: 'late' });
    await t.adapter.stop();
  });

  it('a view stopped before the wait ends says nothing more', async () => {
    const t = await attached(false, 5);
    await t.adapter.stop();
    const before = t.events.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(t.events.slice(before)).toEqual([]);
  });

  it('Interrupt never stops a subagent the view has not trued up, and still stops what it saw start and workflows', async () => {
    // Trued up: shown running, so it keeps going (its own Stop).
    const t = await attached(false);
    t.state.push(tasksChanged([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]));
    await tick();
    t.adapter.send('go');
    await t.adapter.interrupt();
    await tick();
    expect(t.state.interrupts).toBe(1);
    expect(t.state.stopped).toEqual([]);
    await t.adapter.stop();

    // No set came (an older CLI): the rows read interrupted, and the binary's later set names tasks from before.
    const old = await attached(false, 5);
    await new Promise((r) => setTimeout(r, 30));
    old.adapter.send('go');
    old.state.push({ type: 'system', subtype: 'task_started', task_id: 'L1', tool_use_id: 'elsewhere', description: 'd', is_backgrounded: true });
    old.state.push(
      tasksChanged([
        { task_id: 'a1', task_type: 'local_agent', description: 'dig' },
        { task_id: 'L1', task_type: 'local_agent', description: 'started in this view' },
        { task_id: 'W1', task_type: 'local_workflow', description: 'w' },
      ]),
    );
    await tick();
    await old.adapter.interrupt();
    await tick();
    expect(old.state.stopped.sort()).toEqual(['L1', 'W1']);
    await old.adapter.stop();
  });

  it('a view of a binary it started is unchanged: the replayed subagent is interrupted and a set changes nothing', async () => {
    const t = await attached(true);
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    t.state.push(tasksChanged([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }, { task_id: 'z9', task_type: 'local_agent', description: 'x' }]));
    await tick();
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    expect(t.item('z9')).toBeUndefined();
    await expect(t.adapter.stopSubagent('tuA')).rejects.toThrow();
    await t.adapter.stop();
  });

  it("a fork's view shows its source's subagents ended: the source's tasks are not this binary's", async () => {
    const t = await attached(false, 60_000, 'SRC-12345');
    expect(t.read).toEqual(['SRC-12345']);
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    const before = t.events.length;
    t.state.push(tasksChanged([]));
    await tick();
    expect(t.events.slice(before).filter((e) => e.type === 'item')).toEqual([]);
    expect(t.item('tuA')).toMatchObject({ status: 'interrupted' });
    await expect(t.adapter.stopSubagent('tuA')).rejects.toThrow(/not running/);
    await t.adapter.stop();
  });

  it('a replay that fails part way shows nothing of it, and the true-up gives the live subagent a row of its own', async () => {
    const torn = {
      type: 'user',
      uuid: 'u4',
      parent_tool_use_id: null,
      get message(): unknown {
        throw new Error('torn transcript');
      },
    };
    const t = await attached(false, 60_000, undefined, [...stored, torn]);
    expect(t.events.find((e) => e.type === 'notice' && e.code === 'history')).toMatchObject({ level: 'warn' });
    expect(t.item('tuA')).toBeUndefined();
    t.state.push(tasksChanged([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]));
    await tick();
    expect(t.item('tuA')).toBeUndefined();
    expect(t.item('a1')).toMatchObject({ kind: 'subagent', status: 'running' });
    await t.adapter.stopSubagent('a1');
    expect(t.state.stopped).toEqual(['a1']);
    await t.adapter.stop();
  });

  it('a live launch result names its task: a report with no tool use id still finds it', async () => {
    const t = await started();
    t.adapter.send('go');
    t.state.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-L', content: [{ type: 'tool_use', id: 'tuL', name: 'Agent', input: { description: 'live', prompt: 'p' } }] } });
    t.state.push({
      type: 'user',
      parent_tool_use_id: null,
      tool_use_result: { status: 'async_launched', agentId: 'L7', description: 'live', prompt: 'p', outputFile: '/x' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'tuL', content: 'Async agent launched' }] },
    });
    await tick();
    await t.adapter.stopSubagent('tuL');
    expect(t.state.stopped).toEqual(['L7']);
    t.state.push({ type: 'system', subtype: 'task_progress', task_id: 'L7', description: 'live', usage: { total_tokens: 12, tool_uses: 1, duration_ms: 5 }, last_tool_name: 'Read' });
    t.state.push({ type: 'system', subtype: 'task_notification', task_id: 'L7', status: 'completed', summary: 'ok' });
    await tick();
    const items = t.of('item').filter((e) => e.item.id === 'tuL');
    expect(items.at(-2)!.item.meta).toMatchObject({ lastTool: 'Read', tokens: 12 });
    expect(items.at(-1)!.item).toMatchObject({ status: 'completed', output: 'ok' });
    await t.adapter.stop();
  });
});

describe('ClaudeAdapter rewind (file checkpoints)', () => {
  const ON = 'No file checkpoint found for this message.';
  const OFF = 'File rewinding is not enabled.';
  /** A binary with checkpoints on: the probe's random id has none; `files` is what a dry run of `known` lists. */
  const checkpoints = (files: () => string[], known = 'm-1') => (s: ReturnType<typeof fakeSdk>['state']) => {
    s.rewindAnswer = (id, dryRun) =>
      id !== known
        ? { canRewind: false, error: ON }
        : dryRun
          ? { canRewind: true, filesChanged: files(), insertions: 3, deletions: 1 }
          : { canRewind: true, skippedLinks: 0 };
  };

  it('starts the binary keeping file checkpoints', async () => {
    const { state, adapter } = await started();
    expect(state.options).toMatchObject({ enableFileCheckpointing: true });
    await adapter.stop();
  });

  it('offers Rewind only once the binary says it keeps checkpoints', async () => {
    const on = await started(undefined, {}, checkpoints(() => []));
    await tick();
    expect(on.adapter.capabilities().rewind).toBe('files');
    expect(on.of('session').at(-1)!.capabilities.rewind).toBe('files');
    // The probe is a dry run for an id no message has: nothing is restored.
    expect(on.state.rewinds).toEqual([{ id: expect.any(String), dryRun: true }]);
    await on.adapter.stop();
    const off = await started(undefined, {}, (s) => (s.rewindAnswer = () => ({ canRewind: false, error: OFF })));
    await tick();
    expect(off.adapter.capabilities().rewind).toBeUndefined();
    await expect(off.adapter.rewind('m-1', 'preview')).rejects.toThrow(/no file checkpoints/);
    await off.adapter.stop();
    // A binary without the method (an older SDK): no Rewind.
    const old = await started();
    await tick();
    expect(old.adapter.capabilities().rewind).toBeUndefined();
    await old.adapter.stop();
  });

  it("names each message it sends with its own uuid, the point; a message folded into a running turn gets none", async () => {
    const { adapter, state, of } = await started();
    const prompts = state.prompt![Symbol.asyncIterator]();
    adapter.send('hello', undefined, 7);
    const sent = (await prompts.next()).value as SDKUserMessage;
    expect(sent.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(of('rewind-point')).toEqual([{ type: 'rewind-point', point: sent.uuid, at: 7 }]);
    await adapter.steer('and this');
    const steered = (await prompts.next()).value as SDKUserMessage;
    expect(steered.uuid).toBeUndefined();
    expect(of('rewind-point')).toHaveLength(1);
    await adapter.stop();
  });

  it('a preview is a dry run only; an apply dry-runs again and restores only what was confirmed', async () => {
    let files = ['/r/a.ts', '/r/b.ts'];
    const { adapter, state, of } = await started(undefined, {}, checkpoints(() => files));
    await tick();
    state.rewinds.length = 0;
    const preview = await adapter.rewind('m-1', 'preview');
    expect(preview).toEqual({ kind: 'files', files: ['/r/a.ts', '/r/b.ts'], insertions: 3, deletions: 1 });
    expect(state.rewinds).toEqual([{ id: 'm-1', dryRun: true }]);

    // The files changed since the confirm: refused after the dry run, nothing restored.
    files = ['/r/a.ts', '/r/b.ts', '/r/c.ts'];
    state.rewinds.length = 0;
    await expect(adapter.rewind('m-1', 'apply', preview)).rejects.toThrow(/changed since you confirmed/);
    expect(state.rewinds).toEqual([{ id: 'm-1', dryRun: true }]);

    files = ['/r/b.ts', '/r/a.ts'];
    state.rewinds.length = 0;
    const done = await adapter.rewind('m-1', 'apply', preview);
    expect(state.rewinds).toEqual([
      { id: 'm-1', dryRun: true },
      { id: 'm-1', dryRun: false },
    ]);
    expect(done).toMatchObject({ kind: 'files', skippedLinks: 0 });
    expect(of('notice').at(-1)).toMatchObject({ code: 'rewound', text: expect.stringMatching(/^Claude rewound the files .*: the 2 files \(\+3 −1\) the dry run listed were put back/) });
    // The notice names the files the dry run listed, relative to the session's directory.
    expect(of('notice').at(-1)!.text).toMatch(/\): b\.ts, a\.ts$/);
    await adapter.stop();
  });

  it('names the listed files in the notice when some were left as they are, and when the rewind threw while running', async () => {
    const left = await started(undefined, {}, checkpoints(() => ['/r/a.ts', '/r/sub/b.ts']));
    await tick();
    const preview = await left.adapter.rewind('m-1', 'preview');
    const dryRun = left.state.rewindAnswer!;
    left.state.rewindAnswer = (id, isDry) => (isDry ? dryRun(id, isDry) : { canRewind: true, skippedLinks: 1 });
    await left.adapter.rewind('m-1', 'apply', preview);
    expect(left.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'rewound' });
    expect(left.of('notice').at(-1)!.text).toMatch(/left 1 as it is .*: a\.ts, sub\/b\.ts$/);
    await left.adapter.stop();

    const threw = await started(undefined, {}, checkpoints(() => ['/r/a.ts']));
    await tick();
    const p2 = await threw.adapter.rewind('m-1', 'preview');
    const dry2 = threw.state.rewindAnswer!;
    threw.state.rewindAnswer = (id, isDry) => {
      if (!isDry) throw new Error('binary gone');
      return dry2(id, isDry);
    };
    await expect(threw.adapter.rewind('m-1', 'apply', p2)).rejects.toThrow(/some files may already be rewound/);
    expect(threw.of('notice').at(-1)).toMatchObject({
      level: 'warn',
      code: 'rewound',
      text: "Claude's rewind failed (binary gone); some of these files may already be rewound, check them: a.ts",
    });
    await threw.adapter.stop();
  });

  it("refuses an apply with no confirmed outcome, a point it has no checkpoint of, and the binary's refusal", async () => {
    const { adapter, state } = await started(undefined, {}, checkpoints(() => ['/r/a.ts']));
    await tick();
    state.rewinds.length = 0;
    await expect(adapter.rewind('m-1', 'apply')).rejects.toThrow(/changed since you confirmed/);
    expect(state.rewinds.filter((r) => !r.dryRun)).toEqual([]);
    await expect(adapter.rewind('other', 'preview')).rejects.toThrow(ON);
    state.rewindAnswer = (_id, dryRun) => (dryRun ? { canRewind: true, filesChanged: ['/r/a.ts'], insertions: 3, deletions: 1 } : { canRewind: false, error: 'backup missing' });
    await expect(adapter.rewind('m-1', 'apply', { kind: 'files', files: ['/r/a.ts'], insertions: 3, deletions: 1 })).rejects.toThrow('backup missing');
    await adapter.stop();
  });

  it('refuses while a turn runs, and when one starts during the dry run: nothing restored', async () => {
    const preview = { kind: 'files' as const, files: ['/r/a.ts'], insertions: 3, deletions: 1 };
    const running = await started(undefined, {}, checkpoints(() => ['/r/a.ts']));
    await tick();
    running.adapter.send('busy');
    running.state.rewinds.length = 0;
    await expect(running.adapter.rewind('m-1', 'preview')).rejects.toThrow(/A turn is running/);
    await expect(running.adapter.rewind('m-1', 'apply', preview)).rejects.toThrow(/A turn is running/);
    expect(running.state.rewinds).toEqual([]);
    await running.adapter.stop();

    const late = await started(undefined, {}, checkpoints(() => ['/r/a.ts']));
    await tick();
    const dryRun = late.state.rewindAnswer!;
    late.state.rewindAnswer = (id, isDry) => {
      // A message is sent while the apply's own dry run is out.
      if (isDry && id === 'm-1') late.adapter.send('meanwhile');
      return dryRun(id, isDry);
    };
    late.state.rewinds.length = 0;
    await expect(late.adapter.rewind('m-1', 'apply', preview)).rejects.toThrow(/A turn started; nothing was rewound/);
    expect(late.state.rewinds.filter((r) => !r.dryRun)).toEqual([]);
    await late.adapter.stop();
  });

  it('refuses an apply whose dry run lists no file, even one the user confirmed as empty', async () => {
    const { adapter, state } = await started(undefined, {}, checkpoints(() => []));
    await tick();
    state.rewinds.length = 0;
    // An empty confirm matches an empty dry run: the refusal is what keeps the real rewind from running.
    state.rewindAnswer = (id, dryRun) => (id !== 'm-1' ? { canRewind: false, error: ON } : dryRun ? { canRewind: true, filesChanged: [] } : { canRewind: true, skippedLinks: 0 });
    await expect(adapter.rewind('m-1', 'apply', { kind: 'files', files: [] })).rejects.toThrow(/Nothing to restore/);
    expect(state.rewinds.filter((r) => !r.dryRun)).toEqual([]);
    await adapter.stop();
  });

  it('a probe whose answer says neither on nor off offers no Rewind', async () => {
    const odd = await started(undefined, {}, (s) => (s.rewindAnswer = () => ({ canRewind: false, error: 'something else' })));
    await tick();
    expect(odd.adapter.capabilities().rewind).toBeUndefined();
    await odd.adapter.stop();
  });
});

describe('ClaudeAdapter under the host session: queued messages sent together', () => {
  const result = { type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, total_cost_usd: 0 };

  it('the queued messages are one SDK user message with one uuid, the row\'s point; Send all now is one steered message', async () => {
    const sdk = fakeSdk();
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
    const out: AgentLogEntry[] = [];
    const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
    await session.start('/r');
    await tick();
    const prompts = sdk.state.prompt![Symbol.asyncIterator]();
    await session.handle({ op: 'send', text: 'first' });
    const first = (await prompts.next()).value as SDKUserMessage;
    await session.handle({ op: 'send', text: 'a', images: [pngImage('1.png')] });
    await session.handle({ op: 'send', text: 'b', images: [pngImage('2.png')] });
    sdk.state.push(result);
    await tick();
    const batch = (await prompts.next()).value as SDKUserMessage;
    const content = batch.message.content as Array<{ type: string; text?: string }>;
    // One message: both images in order, then the joined text.
    expect(content.map((c) => c.type)).toEqual(['image', 'image', 'text']);
    expect(content.at(-1)!.text).toBe('a\nb');
    expect(batch.uuid).toMatch(/^[0-9a-f-]{36}$/);
    const rows = () =>
      out.reduce(foldAgentEvent, emptyAgentView()).entries.flatMap((e) => (e.type === 'user' ? [{ text: e.text, point: e.point }] : []));
    expect(rows()).toEqual([
      { text: 'first', point: first.uuid },
      { text: 'a\nb', point: batch.uuid },
    ]);
    await session.handle({ op: 'send', text: 'c' });
    await session.handle({ op: 'send', text: 'd' });
    await session.handle({ op: 'send', text: '/compact' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    const steered = (await prompts.next()).value as SDKUserMessage;
    expect(steered).toMatchObject({ message: { content: 'c\nd' }, priority: 'next' });
    expect(steered.uuid).toBeUndefined();
    // The command waits for its own turn, sent as typed.
    sdk.state.push(result);
    await tick();
    expect(((await prompts.next()).value as SDKUserMessage).message.content).toBe('/compact');
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb', 'c\nd', '/compact']);
    await adapter.stop();
  });
});

describe('ClaudeAdapter /cd (set_cwd)', () => {
  const client = { remote: false, setSession: async () => undefined, stop: vi.fn() } as never;
  async function moving(answer: ((path: string) => unknown) | null, broker = true) {
    const sdk = fakeSdk();
    sdk.state.setCwdAnswer = answer;
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({ queryFn: sdk.queryFn, statusDelayMs: 0 });
    await adapter.start({ cwd: '/r', ...(broker ? { broker: { client, id: 'a', from: 0, sessionId: 'S1', fresh: true } } : {}) }, (e) => events.push(e));
    await tick();
    const commands = () => events.filter((e) => e.type === 'commands').at(-1) as Extract<AgentEvent, { type: 'commands' }> | undefined;
    return { ...sdk, adapter, commands };
  }
  const ok = (path: string) => ({ status: 'ok', cwd: path, changed: true, transcript_relocated: true });

  it("offers the pane's /cd over a helper with an SDK that can move the session, in place of the binary's", async () => {
    const { adapter, commands } = await moving(ok, true);
    expect(adapter.capabilities().changeDirectory).toBe('relocate');
    expect(commands()!.commands.map((c) => c.name)).toEqual(['cd', 'review']);
    await adapter.stop();
    for (const [answer, broker] of [
      [null, true],
      [ok, false],
    ] as const) {
      const other = await moving(answer, broker);
      expect(other.adapter.capabilities().changeDirectory).toBeUndefined();
      expect(other.commands()!.commands.map((c) => c.name)).toEqual(['review']);
      await other.adapter.stop();
    }
  });

  it('asks the binary to move with the path alone, never accepting trust for it', async () => {
    const { adapter, state } = await moving(ok);
    await adapter.changeDirectory('/r2');
    expect(state.cwds).toEqual(['/r2']);
    await adapter.stop();
  });

  it("refuses a directory Claude Code has not trusted, and the binary's own refusals, without moving back", async () => {
    const trust = await moving(() => ({ status: 'needs_trust', directory: '/r2', trust_root: '/' }));
    await expect(trust.adapter.changeDirectory('/r2')).rejects.toThrow(needsTrustText('/r2'));
    expect(trust.state.cwds).toEqual(['/r2']);
    await trust.adapter.stop();
    const busy = await moving(() => ({ status: 'rejected', reason: 'busy', message: 'Cannot change directory while a turn is running' }));
    await expect(busy.adapter.changeDirectory('/r2')).rejects.toThrow('Cannot change directory while a turn is running');
    expect(busy.state.cwds).toEqual(['/r2']);
    await busy.adapter.stop();
    const odd = await moving(() => ({ status: 'maybe' }));
    await expect(odd.adapter.changeDirectory('/r2')).rejects.toThrow('Claude did not say whether it moved');
    await odd.adapter.stop();
  });

  it('moves back from another directory than asked, or from a move that left the conversation behind', async () => {
    const elsewhere = await moving((p) => (p === '/r2' ? ok('/elsewhere') : ok(p)));
    await expect(elsewhere.adapter.changeDirectory('/r2')).rejects.toThrow('instead of /r2, so it was moved back');
    expect(elsewhere.state.cwds).toEqual(['/r2', '/r']);
    await elsewhere.adapter.stop();
    const behind = await moving((p) => ({ ...ok(p), transcript_relocated: p === '/r' }));
    await expect(behind.adapter.changeDirectory('/r2')).rejects.toThrow('could not move the conversation');
    expect(behind.state.cwds).toEqual(['/r2', '/r']);
    await behind.adapter.stop();
  });

  it('fails closed when the move back is not confirmed: refused, answered elsewhere, without its conversation, or thrown', async () => {
    const backs: Array<[string, (p: string) => unknown]> = [
      ['refused', () => ({ status: 'needs_trust', directory: '/r' })],
      ['rejected', () => ({ status: 'rejected', message: 'no' })],
      ['elsewhere', () => ok('/other')],
      ['left behind', (p) => ({ ...ok(p), transcript_relocated: false })],
      ['thrown', () => new Error('the binary went away')],
    ];
    for (const [what, back] of backs) {
      const s = await moving((p) => (p === '/r2' ? ok('/elsewhere') : back(p)));
      const err = await s.adapter.changeDirectory('/r2').then(() => null, (e: unknown) => e);
      expect(err, what).toBeInstanceOf(ChangeDirectoryStranded);
      expect((err as Error).message, what).toBe(strandedText('/elsewhere', '/r2', '/r'));
      expect(s.state.cwds, what).toEqual(['/r2', '/r']);
      await s.adapter.stop();
    }
    // The conversation left behind and not taken back either: stranded in the asked directory, said so.
    const behind = await moving((p) => ({ ...ok(p), transcript_relocated: false }));
    await expect(behind.adapter.changeDirectory('/r2')).rejects.toThrow(strandedText('/r2', '/r2', '/r'));
    await behind.adapter.stop();
  });

  it('answers a move to the directory it is already in (asked again) as done', async () => {
    const s = await moving((p) => ({ status: 'ok', cwd: p, changed: false }));
    await s.adapter.changeDirectory('/r2');
    expect(s.state.cwds).toEqual(['/r2']);
    await s.adapter.stop();
  });

  it('refuses where the SDK has no setCwd', async () => {
    const { adapter } = await moving(null);
    await expect(adapter.changeDirectory('/r2')).rejects.toThrow(SET_CWD_UNSUPPORTED);
    await adapter.stop();
  });
});
