/**
 * An in-memory stand-in for the helper broker's ACP proxy in front of `agy acp`, for the adapter's tests: no agy, no
 * helper, no model. It speaks the frame contract of `protocol.ts` (`_cockpit/session_state` on attach, ring frames
 * with sequence numbers, answers as direct lines) and plays agy's side from recorded shapes (P0, agy 1.6.1) with
 * placeholder content. Test code only: nothing in the app imports it.
 */
import type { AcpLine, AcpTransport, AcpViewEnd } from '../acp/transport';

export type Msg = Record<string, unknown> & { id?: string | number; method?: string; params?: Record<string, unknown> };

export const FAKE_SESSION = '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
export const OTHER_SESSION = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
export const FAKE_DATA_DIR = '/home/u/.gemini/antigravity-cli';

export const MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'plan', name: 'Plan' },
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'auto', name: 'Auto' },
  ],
};
export const MODELS = { currentModelId: 'model-a', availableModels: [{ modelId: 'model-a', name: 'Model A' }] };

/** agy's base models as the `model` config option offers them, and each model's thinking levels (the first is its default). */
export const CONFIG_MODELS: Record<string, { name: string; levels: string[] }> = {
  'gemini-neon': { name: 'Gemini Neon', levels: ['low', 'medium', 'high', 'extra'] },
  'gemini-carbon': { name: 'Gemini Carbon', levels: ['low', 'medium', 'high'] },
  'claude-sonnet': { name: 'Claude Sonnet', levels: ['default'] },
};
export const DEFAULT_CONFIG_MODEL = 'gemini-neon';
const LEVEL_NAMES: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', extra: 'Extra', default: 'Default' };

export interface FakeState {
  attach: number;
  asOf: number;
  sessionId: string;
  prompts: { attach: number; id: string | number; sessionId: string; seq: number }[];
  loadInFlight: boolean;
  newInFlight: boolean;
  ready: Record<string, unknown> | null;
  dataDir?: string;
  /** agy's requests raised during a prompt and still waiting (absent from an older helper). */
  pending?: { id: string | number; method: string; seq: number }[];
  /** The config ids the helper forwards (absent from a helper older than wave A1). */
  configIds?: string[];
}

export interface FakeOptions {
  /** The state line sent on attach; false: none is sent. */
  state?: Partial<FakeState> | false;
  agyVersion?: string;
  protocolVersion?: number;
  /** The mode agy reports in a session answer. */
  reportedMode?: string;
  /** The mode ids a session answer offers (default: all four). */
  availableModes?: string[];
  /** Modes `session/set_mode` refuses. */
  refuseModes?: string[];
  /** The refusal's text (default: agy's own; the helper's allowlist refusal reads otherwise). */
  refuseModeMessage?: string;
  /** `session/set_mode` is answered only when the test calls `answerSetMode()`. */
  holdSetMode?: boolean;
  /** Updates sent right after a `session/set_mode` answer, in the same chunk (no microtask between). */
  afterSetModeAnswer?: Record<string, unknown>[];
  /** A refused `session/set_mode` is first reported as taken (`current_mode_update` of the asked mode). */
  reportBeforeRefusal?: boolean;
  /** `session/set_mode` is never answered (a request that times out). */
  dropSetMode?: boolean;
  /** An error answer to `session/new` or `session/load`. */
  newError?: { code: number; message: string };
  loadError?: { code: number; message: string };
  /** A failed `session/load` sends no `_cockpit/load_failed` frame (a helper older than that frame). */
  noLoadFailedFrame?: boolean;
  /** The updates a `session/load` replays. */
  replay?: Record<string, unknown>[];
  /** An error answer to `session/prompt`, with no frame (refused by the helper before agy). */
  promptError?: { code: number; message: string };
  /** `session/cancel` ends the open prompts with `cancelled`. */
  cancelEnds?: boolean;
  /** No `configOptions` in session answers (an agy that has none). */
  noConfig?: boolean;
  /** Config values `session/set_config_option` refuses with -32602 (as agy refuses an unknown one). */
  refuseConfig?: string[];
  /** `session/set_config_option` is never answered. */
  dropConfig?: boolean;
  /** `session/set_config_option` is answered only when the test calls `answerHeld()`. */
  holdConfig?: boolean;
  /** A `set_config_option` answer and update carry this mode in the mode option instead of agy's current one. */
  configMode?: string;
  /** A `set_config_option` sends no `config_option_update`: only its answer carries the config. */
  noConfigUpdate?: boolean;
  /** The state line names no `configIds` (a helper older than wave A1). */
  oldHelper?: boolean;
  /** `initialize` announces `promptCapabilities.image` (wave A2). */
  images?: boolean;
  /** What `initialize` gives as `sessionCapabilities.fork` (wave A3); absent: not announced. */
  sessionFork?: unknown;
}

/** A prompt's content as the helper's "prompt started" frame records it (`acpRingPrompt`): no image data. */
export function ringPrompt(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((raw) => {
    const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!b) return {};
    if (b['type'] === 'text') return b;
    const kept: Record<string, unknown> = {};
    for (const k of ['type', 'mimeType', 'uri', 'name']) if (typeof b[k] === 'string' && (b[k] as string).length <= 1024) kept[k] = b[k];
    return kept;
  });
}

export class FakeAcpProxy implements AcpTransport {
  readonly attached = Promise.resolve();
  readonly written: Msg[] = [];
  readonly answers: Msg[] = [];
  closed = false;
  seq = 0;
  readonly attach: number;
  /** Open prompts: the proxy's own record (by this view's id). */
  readonly open = new Map<string | number, { attach: number }>();
  private readonly heldSetMode: Msg[] = [];
  private readonly heldConfig: Msg[] = [];
  private lineHandlers: Array<(l: AcpLine) => void> = [];
  private gapHandlers: Array<(n: number) => void> = [];
  private exitHandlers: Array<(why: AcpViewEnd) => void> = [];
  private agyRequests = 0;
  sessionId = FAKE_SESSION;
  /** The next `session/prompt` is refused with this, with no frame (the helper refused it before agy), once. */
  nextPromptError: { code: number; message: string } | null = null;
  /** agy's model and thinking level in this process (a load in a new process resets them: `resetConfig`). */
  configModel = DEFAULT_CONFIG_MODEL;
  configThinking = CONFIG_MODELS[DEFAULT_CONFIG_MODEL]!.levels[0]!;
  mode = 'default';

  constructor(readonly opts: FakeOptions = {}) {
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

  // ---- What the test drives ----

  methods(): string[] {
    return this.written.filter((m) => m.method !== undefined).map((m) => m.method!);
  }
  sent(method: string): Msg[] {
    return this.written.filter((m) => m.method === method);
  }
  sendState(over: Partial<FakeState> = {}): void {
    const s: FakeState = {
      attach: this.attach,
      asOf: this.seq,
      sessionId: '',
      prompts: [],
      loadInFlight: false,
      newInFlight: false,
      ready: null,
      dataDir: FAKE_DATA_DIR,
      ...(this.opts.oldHelper ? {} : { configIds: ['model', 'thought_level'] }),
      ...over,
    };
    if (over.dataDir === undefined && 'dataDir' in over) delete s.dataDir;
    this.direct({ jsonrpc: '2.0', method: '_cockpit/session_state', params: s });
  }
  frame(msg: Record<string, unknown>): number {
    this.seq += 1;
    const seq = this.seq;
    for (const h of this.lineHandlers) h({ kind: 'frame', seq, line: JSON.stringify(msg) });
    return seq;
  }
  /** A frame with a number at or under the last state's `asOf` (a ring replay the state already reflects). */
  frameAt(seq: number, msg: Record<string, unknown>): void {
    for (const h of this.lineHandlers) h({ kind: 'frame', seq, line: JSON.stringify(msg) });
  }
  direct(msg: Record<string, unknown>): void {
    for (const h of this.lineHandlers) h({ kind: 'direct', line: JSON.stringify(msg) });
  }
  raw(line: string): void {
    for (const h of this.lineHandlers) h({ kind: 'direct', line });
  }
  update(update: Record<string, unknown>, sessionId = this.sessionId): void {
    this.frame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }
  /** A request of agy's, in the ring (during a prompt). Returns its id. */
  request(method: string, params: Record<string, unknown>): string {
    const id = `agy-${(this.agyRequests += 1)}`;
    this.frame({ jsonrpc: '2.0', id, method, params: { sessionId: this.sessionId, ...params } });
    return id;
  }
  answerTo(id: string): Msg | undefined {
    return this.answers.find((a) => a.id === id);
  }
  /** Another view's prompt (attach 2). */
  otherPrompt(id: number, text: string): void {
    this.open.set(id, { attach: 2 });
    this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_started', params: { sessionId: this.sessionId, attach: 2, id, prompt: [{ type: 'text', text }] } });
  }
  /** The open prompts of this view, oldest first (their ids). */
  ownOpen(): (string | number)[] {
    return [...this.open].filter(([, p]) => p.attach === this.attach).map(([id]) => id);
  }
  /** Ends one prompt with agy's answer carrying `usage` (the last prompt of a turn carries it [P, fake]). */
  endPromptWithUsage(id: string | number, usage: Record<string, unknown>): void {
    if (!this.open.delete(id)) return;
    this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_ended', params: { sessionId: this.sessionId, attach: this.attach, id, stopReason: 'end_turn' } });
    this.direct({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage } });
  }
  endPrompt(stopReason = 'end_turn', id?: string | number, error?: { code: number; message: string }): void {
    const ids = id === undefined ? [...this.open.keys()] : [id];
    for (const pid of ids) {
      const p = this.open.get(pid);
      if (!p) continue;
      this.open.delete(pid);
      this.frame({
        jsonrpc: '2.0',
        method: '_cockpit/prompt_ended',
        params: { sessionId: this.sessionId, attach: p.attach, id: pid, ...(error ? { error } : { stopReason }) },
      });
      if (p.attach === this.attach) this.direct(error ? { jsonrpc: '2.0', id: pid, error } : { jsonrpc: '2.0', id: pid, result: { stopReason } });
    }
  }
  gap(): void {
    for (const h of this.gapHandlers) h(this.seq + 1);
  }
  exit(why: AcpViewEnd): void {
    for (const h of this.exitHandlers.splice(0)) h(why);
  }
  /**
   * Answers every held `session/set_config_option`, then every held `session/set_mode`, in one chunk (no microtask
   * between the lines): each config answer carries the mode agy runs at when it answers.
   */
  answerHeld(): void {
    for (const m of this.heldConfig.splice(0)) this.setConfig(m, true);
    this.answerSetMode();
  }
  /** Answers every held `session/set_mode`, oldest first (or newest first). */
  answerSetMode(newestFirst = false): void {
    const held = this.heldSetMode.splice(0);
    for (const m of newestFirst ? held.reverse() : held) this.setMode(m);
  }

  // ---- agy's side ----

  modes(mode = this.opts.reportedMode ?? 'default'): Record<string, unknown> {
    const ids = this.opts.availableModes;
    return { availableModes: ids ? MODES.availableModes.filter((m) => ids.includes(m.id)) : MODES.availableModes, currentModeId: mode };
  }

  /** agy's `configOptions` as it answers them: model, thinking level of that model, mode [P]. */
  configOptions(mode = this.mode): Record<string, unknown>[] {
    const levels = CONFIG_MODELS[this.configModel]?.levels ?? [];
    return [
      { id: 'model', name: 'Model', type: 'select', currentValue: this.configModel, options: Object.entries(CONFIG_MODELS).map(([value, m]) => ({ value, name: m.name })) },
      ...(levels.length
        ? [{ id: 'thought_level', name: 'Thinking', type: 'select', currentValue: this.configThinking, options: levels.map((value) => ({ value, name: LEVEL_NAMES[value] ?? value })) }]
        : []),
      { id: 'mode', name: 'Mode', type: 'select', currentValue: mode, options: MODES.availableModes.map((m) => ({ value: m.id, name: m.name })) },
    ];
  }
  /** A new agy process: the model and thinking level are agy's defaults again (P, fake). */
  resetConfig(): void {
    this.configModel = DEFAULT_CONFIG_MODEL;
    this.configThinking = CONFIG_MODELS[DEFAULT_CONFIG_MODEL]!.levels[0]!;
  }

  private ready(method: string, id: unknown, mode = this.opts.reportedMode ?? 'default'): Record<string, unknown> {
    this.mode = mode;
    return {
      sessionId: this.sessionId,
      method,
      attach: this.attach,
      id,
      models: MODELS,
      modes: this.modes(mode),
      ...(this.opts.noConfig ? {} : { configOptions: this.configOptions(mode) }),
    };
  }

  private handle(m: Msg): void {
    const p = m.params ?? {};
    switch (m.method) {
      case 'initialize':
        return this.direct({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: this.opts.protocolVersion ?? 1,
            agentInfo: { name: 'Antigravity ACP Server', version: this.opts.agyVersion ?? '1.6.1' },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: this.opts.images === true, audio: true, embeddedContext: true },
              ...('sessionFork' in this.opts ? { sessionCapabilities: { fork: this.opts.sessionFork } } : {}),
            },
          },
        });
      case 'session/new': {
        if (this.opts.newError) return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.newError });
        const ready = this.ready('session/new', m.id);
        this.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: ready });
        return this.direct({
          jsonrpc: '2.0',
          id: m.id,
          result: { sessionId: this.sessionId, models: MODELS, modes: ready['modes'], ...(ready['configOptions'] ? { configOptions: ready['configOptions'] } : {}) },
        });
      }
      case 'session/load': {
        this.sessionId = String(p['sessionId']);
        this.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: this.sessionId, attach: this.attach, id: m.id } });
        if (this.opts.loadError) {
          if (!this.opts.noLoadFailedFrame) {
            this.frame({ jsonrpc: '2.0', method: '_cockpit/load_failed', params: { sessionId: this.sessionId, attach: this.attach, id: m.id, error: this.opts.loadError } });
          }
          return this.direct({ jsonrpc: '2.0', id: m.id, error: this.opts.loadError });
        }
        for (const u of this.opts.replay ?? []) this.update(u);
        const ready = this.ready('session/load', m.id);
        this.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: ready });
        return this.direct({ jsonrpc: '2.0', id: m.id, result: { models: MODELS, modes: ready['modes'], ...(ready['configOptions'] ? { configOptions: ready['configOptions'] } : {}) } });
      }
      case 'session/set_mode':
        if (this.opts.dropSetMode) return;
        if (this.opts.holdSetMode) return void this.heldSetMode.push(m);
        return this.setMode(m);
      case 'session/set_config_option':
        if (this.opts.holdConfig) return void this.heldConfig.push(m);
        return this.setConfig(m);
      case 'session/prompt': {
        const refused = this.opts.promptError ?? this.nextPromptError;
        this.nextPromptError = null;
        if (refused) return this.direct({ jsonrpc: '2.0', id: m.id, error: refused });
        this.open.set(m.id!, { attach: this.attach });
        this.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_started', params: { sessionId: this.sessionId, attach: this.attach, id: m.id, prompt: ringPrompt(p['prompt']) } });
        return;
      }
      case 'session/cancel':
        if (this.opts.cancelEnds) this.endPrompt('cancelled');
        return;
    }
  }

  /** As agy answers it [P]: the whole config, after a `config_option_update` (a model change resets the thinking level). */
  private setConfig(m: Msg, held = false): void {
    if (this.opts.dropConfig && !held) return;
    const id = String(m.params?.['configId']);
    const value = String(m.params?.['value']);
    const known = id === 'model' ? value in CONFIG_MODELS : id === 'thought_level' ? (CONFIG_MODELS[this.configModel]?.levels ?? []).includes(value) : false;
    if (!known || this.opts.refuseConfig?.includes(value)) {
      return this.direct({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: id === 'model' ? 'Unknown model ID' : `Thinking level ${value} is not offered` } });
    }
    if (id === 'model') {
      this.configModel = value;
      this.configThinking = CONFIG_MODELS[value]!.levels[0]!;
    } else this.configThinking = value;
    const opts = this.configOptions(this.opts.configMode ?? this.mode);
    if (!this.opts.noConfigUpdate) this.update({ sessionUpdate: 'config_option_update', configOptions: opts });
    this.direct({ jsonrpc: '2.0', id: m.id, result: { configOptions: opts } });
  }

  private setMode(m: Msg): void {
    const mode = String(m.params?.['modeId']);
    if (this.opts.refuseModes?.includes(mode)) {
      if (this.opts.reportBeforeRefusal) this.update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
      return this.direct({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: this.opts.refuseModeMessage ?? 'mode not available' } });
    }
    this.mode = mode;
    this.update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    this.direct({ jsonrpc: '2.0', id: m.id, result: {} });
    for (const u of this.opts.afterSetModeAnswer ?? []) this.update(u);
  }
}
