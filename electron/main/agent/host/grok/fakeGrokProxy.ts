/**
 * An in-memory stand-in for the helper broker's ACP proxy in front of `grok agent stdio`, for the adapter's tests: no
 * grok, no helper, no model. It speaks the frame contract of `../acp/protocol.ts` with grok's additions (the state
 * line's `background`, `selfTurn`, `editsSession`; the self-turn frames) and plays grok's side from P0's and P1's
 * recorded shapes (grok 2.0.31) with placeholder content. Its defaults are 2.0.31's measured behaviour. Test code
 * only: nothing in the app imports it.
 */
import type { AcpLine, AcpTransport, AcpViewEnd } from '../acp/transport';

export type Msg = Record<string, unknown> & { id?: string | number; method?: string; params?: Record<string, unknown> };

export const GROK_FAKE_SESSION = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
export const GROK_FAKE_CHILD = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** P1's three option sets per tool, and P0's fourth [P1]. */
export const OPTION_SETS = {
  write: [
    { optionId: 'allow-edits-session', name: 'allow edits this session', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' },
  ],
  shell: [
    { optionId: 'always-allow', name: 'always allow', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' },
    { optionId: 'reject-always', name: 'reject always', kind: 'reject_always' },
  ],
  notAllowlisted: [
    { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
    { optionId: 'allow-always', name: 'allow always', kind: 'allow_always' },
    { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' },
  ],
  mcp: [
    { optionId: 'always-allow', name: 'always allow', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' },
  ],
} as const;

export const MODEL_OPTIONS = [
  { value: 'model-one', name: 'Model One' },
  { value: 'model-two', name: 'Model Two' },
];

export interface GrokFakeState {
  attach: number;
  asOf: number;
  sessionId: string;
  prompts: { attach: number; id: string | number }[];
  loadInFlight: boolean;
  newInFlight: boolean;
  ready: Record<string, unknown> | null;
  pending?: { id: string | number; method: string; seq: number; child?: string }[];
  configIds?: string[];
  background?: { tasks: string[]; subagents: { subagentId: string; childSessionId: string }[]; overflow: boolean };
  selfTurn?: boolean;
  selfTurnsStopped?: number;
  editsSession?: boolean;
  level?: string;
}

export interface GrokFakeOptions {
  state?: Partial<GrokFakeState> | false;
  /** `_meta.agentVersion` (absent key: `null`). */
  agentVersion?: string | null;
  protocolVersion?: number;
  /** How many models the `model` option lists (default 1, as P0 saw). */
  models?: number;
  loadError?: { code: number; message: string; data?: unknown };
  newError?: { code: number; message: string; data?: unknown };
  replay?: Record<string, unknown>[];
  /** Whole frames a load's replay also carries (grok's `_x.ai/session/update` of a spawn), after `replay`. */
  replayFrames?: Record<string, unknown>[];
  /** `initialize` answers this error. */
  initError?: { code: number; message: string };
  images?: boolean;
  /** `session/cancel` ends the open prompts `cancelled`. */
  cancelEnds?: boolean;
  /** `_x.ai/interject` answers `queued` (default) or this error. */
  interjectError?: { code: number; message: string };
  /** `_x.ai/interject/withdraw` answers this status (default `withdrawing`). */
  withdrawStatus?: string;
  /** Grok settles each interjection with this state before it answers `_x.ai/interject`. */
  settleFirst?: 'delivered' | 'cancelled';
}

export class FakeGrokProxy implements AcpTransport {
  readonly attached = Promise.resolve();
  readonly written: Msg[] = [];
  readonly answers: Msg[] = [];
  closed = false;
  seq = 0;
  readonly attach: number;
  readonly open = new Map<string | number, { attach: number }>();
  private lineHandlers: Array<(l: AcpLine) => void> = [];
  private gapHandlers: Array<(n: number) => void> = [];
  private exitHandlers: Array<(why: AcpViewEnd) => void> = [];
  private grokRequests = 0;
  sessionId = GROK_FAKE_SESSION;
  mode = 'default';
  model = MODEL_OPTIONS[0]!.value;

  constructor(readonly opts: GrokFakeOptions = {}) {
    this.attach = opts.state && typeof opts.state.attach === 'number' ? opts.state.attach : 1;
    if (opts.state !== false) queueMicrotask(() => this.sendState(opts.state || {}));
  }

  write(line: string): void {
    if (this.closed) throw new Error('closed');
    const m = JSON.parse(line) as Msg;
    this.written.push(m);
    if (m.method === undefined) {
      this.answers.push(m);
      return;
    }
    queueMicrotask(() => this.handle(m));
  }
  onLine(h: (l: AcpLine) => void): void {
    this.lineHandlers.push(h);
  }
  onGap(h: (n: number) => void): void {
    this.gapHandlers.push(h);
  }
  onExit(h: (why: AcpViewEnd) => void): void {
    this.exitHandlers.push(h);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.exit({ exited: false, detail: 'detached from the helper' });
  }

  methods(): string[] {
    return this.written.filter((m) => m.method !== undefined).map((m) => m.method!);
  }
  sent(method: string): Msg[] {
    return this.written.filter((m) => m.method === method);
  }
  sendState(over: Partial<GrokFakeState> = {}): void {
    const s: GrokFakeState = {
      attach: this.attach,
      asOf: this.seq,
      sessionId: '',
      prompts: [],
      loadInFlight: false,
      newInFlight: false,
      ready: null,
      pending: [],
      configIds: ['model'],
      background: { tasks: [], subagents: [], overflow: false },
      selfTurn: false,
      selfTurnsStopped: 0,
      editsSession: false,
      level: 'ask',
      ...over,
    };
    this.direct({ jsonrpc: '2.0', method: '_cockpit/session_state', params: s });
  }
  frame(msg: Record<string, unknown>): number {
    this.seq += 1;
    const seq = this.seq;
    for (const h of this.lineHandlers) h({ kind: 'frame', seq, line: JSON.stringify(msg) });
    return seq;
  }
  direct(msg: Record<string, unknown>): void {
    for (const h of this.lineHandlers) h({ kind: 'direct', line: JSON.stringify(msg) });
  }
  update(update: Record<string, unknown>, sessionId = this.sessionId): void {
    this.frame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }
  notify(method: string, params: Record<string, unknown>): void {
    this.frame({ jsonrpc: '2.0', method, params: { sessionId: this.sessionId, ...params } });
  }
  /** A request of grok's, in the ring. Returns its id. */
  request(method: string, params: Record<string, unknown>): string {
    const id = `grok-${(this.grokRequests += 1)}`;
    this.frame({ jsonrpc: '2.0', id, method, params: { sessionId: this.sessionId, ...params } });
    return id;
  }
  /** grok's permission request for a tool call, with one of the option sets. */
  ask(toolCall: Record<string, unknown>, options: readonly Record<string, unknown>[] = OPTION_SETS.write, meta: Record<string, unknown> = {}): string {
    return this.request('session/request_permission', { toolCall, options, _meta: { approvalId: 'approval-1', ...meta } });
  }
  /** The open prompts as a state line lists them. */
  ownOpenList(): { attach: number; id: string | number }[] {
    return [...this.open].map(([id, p]) => ({ attach: p.attach, id }));
  }
  answerTo(id: string): Msg | undefined {
    return this.answers.find((a) => a.id === id);
  }
  otherPrompt(id: number, text: string): void {
    this.open.set(id, { attach: 2 });
    this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_started', params: { sessionId: this.sessionId, attach: 2, id, prompt: [{ type: 'text', text }] } });
  }
  endPrompt(stopReason = 'end_turn', error?: { code: number; message: string; data?: unknown }, meta?: Record<string, unknown>): void {
    for (const [pid, p] of [...this.open]) {
      this.open.delete(pid);
      this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_ended', params: { sessionId: this.sessionId, attach: p.attach, id: pid, ...(error ? { error } : { stopReason }) } });
      if (p.attach === this.attach) this.direct(error ? { jsonrpc: '2.0', id: pid, error } : { jsonrpc: '2.0', id: pid, result: { stopReason, ...(meta ? { _meta: meta } : {}) } });
    }
  }
  selfTurn(stopped = false): void {
    this.frame({ jsonrpc: '2.0', method: '_cockpit/self_turn_started', params: { sessionId: this.sessionId, stopped } });
  }
  selfTurnEnd(): void {
    this.frame({ jsonrpc: '2.0', method: '_cockpit/self_turn_ended', params: { sessionId: this.sessionId } });
  }
  gap(): void {
    for (const h of this.gapHandlers) h(this.seq + 1);
  }
  exit(why: AcpViewEnd): void {
    for (const h of this.exitHandlers.splice(0)) h(why);
  }

  private configOptions(): Record<string, unknown>[] {
    const n = this.opts.models ?? 1;
    return [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: this.model, options: MODEL_OPTIONS.slice(0, n) }];
  }
  private ready(): Record<string, unknown> {
    return {
      modes: { currentModeId: this.mode, availableModes: [{ id: 'default', name: 'Agent' }, { id: 'plan', name: 'Plan' }, { id: 'ask', name: 'Ask' }] },
      models: { currentModelId: this.model, availableModels: [] },
      configOptions: this.configOptions(),
    };
  }

  private handle(m: Msg): void {
    const p = m.params ?? {};
    switch (m.method) {
      case 'initialize':
        if (this.opts.initError) return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.initError });
        return this.direct({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: this.opts.protocolVersion ?? 1,
            agentCapabilities: { loadSession: true, promptCapabilities: { image: this.opts.images === true, audio: false, embeddedContext: true } },
            _meta: { currentWorkingDirectory: '/w', hostname: 'host-x', ...(this.opts.agentVersion === null ? {} : { agentVersion: this.opts.agentVersion ?? '2.0.31' }) },
          },
        });
      case 'session/new': {
        if (this.opts.newError) return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.newError });
        const ready = this.ready();
        this.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: this.sessionId, method: 'session/new', attach: this.attach, id: m.id, ...ready } });
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { sessionId: this.sessionId, ...ready } });
      }
      case 'session/load': {
        this.sessionId = String(p['sessionId']);
        this.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: this.sessionId, attach: this.attach, id: m.id } });
        if (this.opts.loadError) {
          this.frame({ jsonrpc: '2.0', method: '_cockpit/load_failed', params: { sessionId: this.sessionId, attach: this.attach, id: m.id, error: this.opts.loadError } });
          return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.loadError });
        }
        for (const u of this.opts.replay ?? []) this.update(u);
        for (const f of this.opts.replayFrames ?? []) this.frame(f);
        const ready = this.ready();
        this.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: this.sessionId, method: 'session/load', attach: this.attach, id: m.id, ...ready } });
        return this.direct({ jsonrpc: '2.0', id: m.id, result: ready });
      }
      case 'session/prompt':
        this.open.set(m.id!, { attach: this.attach });
        this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_started', params: { sessionId: this.sessionId, attach: this.attach, id: m.id, prompt: p['prompt'] } });
        return;
      case 'session/cancel':
        if (this.opts.cancelEnds) this.endPrompt('cancelled');
        return;
      case 'session/set_mode':
        this.mode = String(p['modeId']);
        this.update({ sessionUpdate: 'current_mode_update', currentModeId: this.mode });
        return this.direct({ jsonrpc: '2.0', id: m.id, result: {} });
      case 'session/set_config_option':
        this.model = String(p['value']);
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { configOptions: this.configOptions() } });
      case '_x.ai/interject':
        if (this.opts.interjectError) return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.interjectError });
        if (this.opts.settleFirst) this.notify('_x.ai/session/steer_settled', { interjectionId: p['interjectionId'], state: this.opts.settleFirst });
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { result: { status: 'queued' } } });
      case '_x.ai/interject/withdraw':
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { result: { status: this.opts.withdrawStatus ?? 'withdrawing' } } });
      case '_x.ai/session/background_work/kill':
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { killedCount: 0, stopped: true } });
      case '_x.ai/subagent/cancel':
      case '_x.ai/task/kill':
      case '_x.ai/task/list':
      case '_x.ai/subagent/list_running':
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { result: {} } });
    }
  }
}
