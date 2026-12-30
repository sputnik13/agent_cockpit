import { randomUUID } from 'node:crypto';
import { agentIdOfPaneKey } from '@shared/agent/panes';
import {
  callbackMuxOperands,
  NO_CALLBACK_ENVIRONMENT,
  type CallbackEnvironmentSource,
} from '@shared/callback/env';
import type {
  TerminalDataHandler,
  TerminalData,
  TerminalExitHandler,
  TerminalExitInfo,
  TerminalHandle,
  ResumeExpectation,
  TerminalOpenOptions,
  TerminalScrollbackLine,
  AgentPanePlacement,
  MuxSessionInfo,
  MuxTopologySnapshot,
  MuxTopologyLayoutNode,
  TerminalWriteKind,
} from '../types';
import {
  encodeResumeSpec,
  harnessTerminalTail,
  heldSessionOfSpec,
  parseResumeSpec,
  cleanHostPath,
  validateTerminalDir,
  type HarnessTerminalSpec,
} from '@shared/agent/terminalCommand';
import { resolveCallbackEnvironment } from '../../callback/resolveEnvironment';
import type { MuxClient } from './muxClient';

const OUTPUT_POLL_MS = 20;
const EXIT_FINALIZE_RETRY_MS = 50;
const HYDRATED_SCROLLBACK_ROWS = 1_000;
// Cockpit terminals use the remote account's default interactive shell with
// Byobu explicitly disabled. The tiny /bin/sh trampoline expands the daemon's
// $SHELL then execs it, so it is never the pane's lasting process. A login shell
// sourced host profile hooks and could start a nested Byobu session inside the
// daemon-owned mux pane.
//
// The trampoline is where the callback variables enter a mux pane: the daemon
// spawns the pane itself and sets no pane identity, so the project's variables
// and the app-chosen terminal key are `NAME=value` operands to `env`, between
// BYOBU_DISABLE and the shell (see `shellArgs`). They are argv, so spaces and
// shell metacharacters in a value are safe, and no daemon protocol change is needed.
const COCKPIT_SHELL = '/usr/bin/env';
const COCKPIT_SHELL_ENV = ['BYOBU_DISABLE=1'];
const COCKPIT_SHELL_EXEC = ['/bin/sh', '-c', 'exec "${SHELL:-/bin/sh}"'];

type MuxTerminalClient = Pick<MuxClient, 'request'>;

interface MuxConnection {
  open(): Promise<void>;
  current(): MuxTerminalClient;
  close(): void;
  readonly onAttached: Set<(epoch: number) => void>;
  readonly onStolen?: Set<(sessionId: string, byKind?: 'cockpit' | 'tty') => void>;
}

interface CreateSessionResponse {
  session_id: string;
  pane_id: string;
}

interface CreateAgentPaneResponse {
  session_id: string;
  pane_id: string;
  logical_session_id: string;
  window_id: string;
}

/** The daemon of this connection does not know `pane.createAgent`: agent tabs stay as they were. */
export class AgentPanesUnsupportedError extends Error {
  constructor() {
    super('this mux daemon does not support agent panes');
    this.name = 'AgentPanesUnsupportedError';
  }
}

/**
 * The daemon of this connection does not know `window.move`: it predates it. A reconnect of the project
 * updates it (the app's live upgrade); nothing was moved.
 */
/** The Run panel's private tty key (its own one-pane logical session; never a workspace tab). */
export const MUX_RUN_KEY = 'run';

export class MuxMoveUnsupportedError extends Error {
  constructor() {
    super("this host's mux daemon is older than this app and cannot move a window; reconnect the project to update it");
    this.name = 'MuxMoveUnsupportedError';
  }
}

/** What `window.move` answers (cockpit-mux/daemon/window_move.go `MoveWindowResponse`). */
interface MoveWindowResponse {
  window_id: string;
  target_project_id: string;
  logical_session_id: string;
  created_session: boolean;
  moved_session_ids?: string[];
  source: TopologyResponse;
  target: TopologyResponse;
}

/** A moved mux window, as the manager of its old project saw the move. */
export interface MuxWindowMoved {
  source: MuxTopologySnapshot;
  target: MuxTopologySnapshot;
  /** The app's pane keys of the terminal panes that left this project. */
  movedKeys: string[];
}

/** The daemon's `ErrRecoveryConflict` text (cockpit-mux/daemon/operations.go), followed by its diagnostic. */
const RECOVERY_CONFLICT_PREFIX = 'mux recovery record must be explicitly destroyed before creating a session';

/**
 * The daemon refuses every new pane while it holds a recovery record it cannot restore (forced boundary, another
 * engine version, an unreadable catalog). That is deliberate: the record is never overwritten or deleted without an
 * explicit `session.destroy` of `recovered-session`. This error names the record and the user action that clears
 * it (the Sessions dialog lists it as a "cold restart required" row with a destroy button). Nothing is deleted here.
 */
export class MuxRecoveryConflictError extends Error {
  readonly diagnostic: string;
  constructor(diagnostic: string, cause: unknown) {
    super(
      'The cockpit-mux daemon on this host holds a terminal recovery record it cannot restore' +
        (diagnostic ? ` (${diagnostic})` : '') +
        ', so it refuses new terminals until that record is removed. Nothing has been deleted. To start ' +
        'terminals again, open Sessions and destroy the row "recovered-session" marked "cold restart required"; ' +
        'this discards the unrestorable record.',
      { cause },
    );
    this.name = 'MuxRecoveryConflictError';
    this.diagnostic = diagnostic;
  }
}

/** Turn the daemon's recovery refusal into {@link MuxRecoveryConflictError}; any other error is returned as is. */
export function explainRecoveryConflict(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const at = message.indexOf(RECOVERY_CONFLICT_PREFIX);
  if (at < 0) return error;
  const diagnostic = message
    .slice(at + RECOVERY_CONFLICT_PREFIX.length)
    .replace(/^:\s*/, '')
    .trim();
  return new MuxRecoveryConflictError(diagnostic, error);
}

interface AttachSessionResponse {
  seed?: Uint8Array;
  graphics_seed?: Uint8Array;
  resume_sequence?: number;
}

interface OutputChunk {
  sequence: number;
  data: Uint8Array;
}

interface OutputResponse {
  outputs: OutputChunk[];
  exited?: boolean;
}

interface ScrollbackResponse {
  lines: TerminalScrollbackLine[];
}

/** Encode daemon history as a terminal prelude without leaking prior SGR state. */
function encodeScrollback(lines: TerminalScrollbackLine[]): Uint8Array {
  const output: string[] = [];
  for (const line of lines) {
    for (const run of line.runs) {
      output.push('\u001b[0m');
      if (run.sgr) output.push(`\u001b[${run.sgr}m`);
      output.push(run.text);
    }
    output.push('\u001b[0m\r\n');
  }
  return Buffer.from(output.join(''));
}

interface ListedSession {
  session_id: string;
  pane_id: string;
  key: string;
  exited: boolean;
  broadcast: boolean;
  pinned: boolean;
  attached_kind?: 'cockpit' | 'tty';
  logical_session_id?: string;
  window_id?: string;
  broadcast_scope?: 'window' | 'session';
  recovery_diagnostic?: string;
  kind?: 'terminal' | 'agent';
  host_ref?: string;
}

interface TopologyPane {
  session_id: string;
  pane_id: string;
  key: string;
  exited: boolean;
	cols: number;
	rows: number;
	actual_cols?: number;
	actual_rows?: number;
  /** The opaque spec a harness window stored (absent for a plain terminal). */
  resume_spec?: Uint8Array;
  /** Absent from a daemon that predates agent panes. */
  kind?: 'terminal' | 'agent';
  host_ref?: string;
}

interface TopologyWindow {
  window_id: string;
  panes: TopologyPane[];
  active_pane_id?: string;
  zoomed_pane_id?: string;
  layout?: RawTopologyLayoutNode;
}

interface RawTopologyLayoutNode {
  pane_id?: string;
  direction?: 'horizontal' | 'vertical';
  ratio?: number;
  first?: RawTopologyLayoutNode;
  second?: RawTopologyLayoutNode;
}

interface TopologySession {
  session_id: string;
  window_order?: string[];
  windows: TopologyWindow[];
  active_window_id?: string;
}

interface TopologyResponse {
	// keeps response ordering meaningful across asynchronous IPC/SSH reads
  epoch?: string;
  revision: number;
  active_session_id?: string;
  sessions: TopologySession[];
}

type MuxSelection = { sessionId: string; windowId: string; paneId: string };

interface MuxTerminal {
  id: string;
  sessionId: string;
  paneId: string;
  cwd: string;
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  /** Ordered, last-write-wins PTY resize lane for a rapidly settling flex leaf. */
  resizeChain: Promise<void>;
  resizeGeneration: number;
  nextSequence: number;
  dataHandlers: Set<TerminalDataHandler>;
  exitHandlers: Set<TerminalExitHandler>;
  buffered: TerminalData[];
  pollTimer: ReturnType<typeof setTimeout> | null;
  /** A child exit was observed; its daemon catalog deletion is retrying. */
  finalizingExit: boolean;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
  /** Invalidates an in-flight output request when a new attachment supersedes it. */
  pollGeneration: number;
  closed: boolean;
  /** Persisted recovery panes have a seed but no live PTY/output stream. */
  recovered: boolean;
  waitingForReconnect: boolean;
  /** Another client owns the pane; do not automatically steal it back. */
  stolen: boolean;
  rendererFeatures: string[];
  /** Completes when the initial create/recovery attach has acquired a stable
   * daemon identity. Concurrent renderer mounts join it instead of attaching
   * with the deliberately provisional empty session and pane IDs. */
  opening: Promise<boolean>;
}

type FreshMuxTerminalInit = Pick<
  MuxTerminal,
  'id' | 'sessionId' | 'paneId' | 'cwd' | 'cols' | 'rows' | 'cellWidth' | 'cellHeight' | 'opening'
> & { rendererFeatures: readonly string[] };

/** A just-published terminal: no output yet, sequence 1, nothing closed or stolen. */
export function freshMuxTerminal(init: FreshMuxTerminalInit): MuxTerminal {
  return {
    ...init,
    resizeChain: Promise.resolve(),
    resizeGeneration: 0,
    nextSequence: 1,
    dataHandlers: new Set(),
    exitHandlers: new Set(),
    buffered: [],
    pollTimer: null,
    finalizingExit: false,
    finalizeTimer: null,
    pollGeneration: 0,
    closed: false,
    recovered: false,
    waitingForReconnect: false,
    stolen: false,
    rendererFeatures: [...init.rendererFeatures],
  };
}

/**
 * Adapts the cockpit-mux request protocol to Cockpit's established terminal
 * contract. It keeps one daemon-owned session per terminal key and re-attaches
 * each live terminal after the raw SSH bridge receives a fresh epoch.
 */
export class RemoteMuxTerminalManager {
  private readonly clientId = `cockpit-${randomUUID()}`;
  private readonly terminals = new Map<string, MuxTerminal>();
  private readonly detached = new Map<
    string,
    Pick<MuxTerminal, 'sessionId' | 'paneId' | 'nextSequence' | 'recovered'>
  >();
  /** Whether this connection's daemon knows `pane.createAgent`: null until an answer says. */
  private agentPanesSupported: boolean | null = null;
  /** Stable keys deliberately destroyed in this manager lifetime. */
  private readonly retired = new Set<string>();
  /**
   * Keys whose window moved to another project: never created again here (a remount would otherwise
   * start a second shell under the same key in this project); attached again whenever this project lists them (the
   * window moved back: the inventory is read before this set).
   */
  private readonly movedAway = new Set<string>();
  /** The directory of each window {@link createWindow} made, until its key is attached (its splits start there). */
  private readonly createdCwd = new Map<string, string>();
  /**
   * The tail of main's own window creates ({@link createWindow}). They run one at a time, so a create decides "is
   * there a terminal session to put this window in?" on a topology read made AFTER the create before it settled.
   * Two creates on a project with no terminal would otherwise both read "none" and make a session each, and the
   * strip shows the windows of one session only.
   */
  private windowCreates: Promise<void> = Promise.resolve();
  /**
   * The terminal opens ({@link open}, never Run's) that have not yet found their pane or created their session.
   * A {@link createWindow} waits for them before it reads the topology, so it opens its window in the session such
   * an open is creating instead of beside it.
   */
  private readonly openCreates = new Set<Promise<void>>();

  /**
   * `callbackEnvironment` is the PER-PROVIDER environment of this manager's
   * project (the local mux uses this same manager with local values): evaluated at
   * every spawn, so a rebound listener or reconnected helper reaches the next pane.
   * `undefined` from the source means nothing is injected. Injection is gated by
   * no setting: mux sessions are namespaced by the raw project id.
   */
  constructor(
    private readonly connection: MuxConnection,
    private readonly defaultCwd: string,
    private readonly broadcastGroup = '',
    private readonly persistScrollback: () => boolean = () => true,
    private readonly scrollbackLines: () => number = () => 10_000,
    private readonly callbackEnvironment: CallbackEnvironmentSource = NO_CALLBACK_ENVIRONMENT,
  ) {
    connection.onAttached.add(() => {
      // A new channel can reach a new daemon (an upgrade): ask again.
      this.agentPanesSupported = null;
      void this.reconfigureAndReattach();
    });
    connection.onStolen?.add((sessionId, byKind) => {
      for (const term of this.terminals.values()) {
        if (term.sessionId !== sessionId || term.closed) continue;
        term.stolen = true;
        term.waitingForReconnect = true;
        this.stopPolling(term);
        this.emitData(
          term,
          `\r\n[session attached from ${byKind === 'tty' ? 'a terminal' : 'another Cockpit client'}; close and reopen this tab to take it back]\r\n`,
        );
      }
    });
  }

  /**
   * argv of the `/usr/bin/env` trampoline for ONE new pane, keyed by the
   * app-chosen terminal key the daemon is also given as `key`. With a callback
   * environment: `BYOBU_DISABLE=1 <project vars> COCKPIT_CALLBACK_MUX_KEY=<key>
   * /bin/sh -c …`; without one, exactly the argv this manager always sent. The key
   * is known before the pane exists and is what identifies the pane to the
   * callback socket. Used by ALL THREE creation call sites (`session.create`,
   * `pane.split`, `window.new`).
   */
  /**
   * The trampoline argv. A harness window replaces the shell with the harness argv, built and validated here
   * (never taken from the renderer as a command line); the environment operands are the same.
   */
  private shellArgs(key: string, harness?: HarnessTerminalSpec): string[] {
    const environment = resolveCallbackEnvironment(this.callbackEnvironment, `mux key=${key}`);
    const operands = environment ? callbackMuxOperands(environment, key) : undefined;
    // A remote host's harness also gets the PATH it was found with: a script harness needs its interpreter.
    const path = harness?.exe !== undefined ? cleanHostPath(harness.path) : undefined;
    return [
      ...COCKPIT_SHELL_ENV,
      ...(operands ?? []),
      ...(path !== undefined ? [`PATH=${path}`] : []),
      ...(harness ? harnessTerminalTail(harness) : COCKPIT_SHELL_EXEC),
    ];
  }

  /** The `resume_spec` field of a create request: present only for a harness window that records its session. */
  private resumeField(harness?: HarnessTerminalSpec): { resume_spec?: Uint8Array } {
    const spec = harness ? encodeResumeSpec(harness) : undefined;
    return spec ? { resume_spec: spec } : {};
  }

  /**
   * The harness session this terminal's pane was started for, read from the daemon's stored spec and
   * re-validated here; null for a plain terminal, an older daemon (no spec), a spec that fails validation, or a key
   * the daemon does not list. A pane this process has not attached yet (after an app restart a background window is
   * only listed) is answered from the daemon's own inventory, like `scrollback`.
   */
  async harnessInfo(id: string): Promise<(HarnessTerminalSpec & { recovered: boolean }) | null> {
    const term = this.terminals.get(id);
    await this.connection.open();
    let known: Pick<MuxTerminal, 'paneId' | 'recovered'> | undefined = term && term.sessionId !== '' ? term : undefined;
    if (!known) {
      known = this.detached.get(id);
      if (!known) {
        await this.hydrateDetached();
        known = this.detached.get(id);
      }
    }
    if (!known) return null;
    const pane = await this.topologyPane((candidate) => candidate.pane_id === known.paneId);
    if (!pane) return null;
    const spec = parseResumeSpec(pane.resume_spec);
    // A grok window is never reported resumable: there is no resume in place for it.
    return spec ? { ...spec, recovered: spec.harness !== 'grok' && (known.recovered || pane.exited) } : null;
  }

  /** The first pane of the daemon's current topology that `match` accepts (the connection is open); null if none. */
  private async topologyPane(match: (pane: TopologyPane) => boolean): Promise<TopologyPane | null> {
    const topology = await this.connection.current().request<TopologyResponse>('session.topology', {});
    for (const session of topology.sessions ?? []) {
      for (const window of session.windows ?? []) {
        const pane = window.panes.find(match);
        if (pane) return pane;
      }
    }
    return null;
  }

  /**
   * Whether the daemon knows `pane.respawn`: true, false, or null when it could not be told. An empty command is
   * refused with the daemon's own "command is required" before any pane lookup by a daemon that has the
   * operation (the one answer taken as support), and is an unknown operation for one that does not. Any other
   * error (a dropped channel, a timeout) says nothing about the daemon and is reported as unknown, so a caller
   * neither shows Resume on a guess nor remembers a transient failure as a verdict. Nothing is started either way.
   */
  async canRespawn(): Promise<boolean | null> {
    try {
      await this.connection.open();
      await this.connection.current().request('pane.respawn', { pane_id: '', command: '' });
      return true;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/unknown mux operation/i.test(text)) return false;
      return /command is required/i.test(text) ? true : null;
    }
  }

  /**
   * Resume a harness window whose process is gone (a recovered pane after a daemon restart): main rebuilds the
   * command from the stored spec, re-validates it, and asks the daemon to start it in the pane's place. The pane
   * keeps its screen and history. A daemon without the operation is a typed refusal, never a different pane.
   */
  async resumeHarness(
    id: string,
    expected?: ResumeExpectation,
  ): Promise<void> {
    const term = this.require(id);
    const info = await this.harnessInfo(id);
    if (!info) throw new Error('this terminal has no recorded harness session to resume');
    if (info.harness === 'grok') throw new Error('a grok terminal cannot be resumed in place');
    // The caller approved a specific harness, session and (resolved) directory: this second read of the stored
    // spec must still be that one, and the process starts in the approved path, never the stored one.
    if (expected && (info.harness !== expected.harness || (info.resume ?? '') !== expected.sessionId)) {
      throw new Error('the recorded harness session changed while it was being approved; try again');
    }
    if (!info.recovered) throw new Error('the harness is still running in this terminal');
    const supported = await this.canRespawn();
    if (supported === null) throw new Error('could not tell whether this mux daemon can resume a pane; try again');
    if (!supported) throw new Error('this mux daemon cannot resume a pane; restart the mux to update it');
    const { recovered: _recovered, ...stored } = info;
    // A Pi level is never stored with the window: main reads it from the session's record (without it, Pi refuses).
    const spec = expected
      ? {
          ...stored,
          cwd: expected.cwd,
          ...(expected.toolAccess ? { toolAccess: expected.toolAccess } : {}),
          ...(expected.exe !== undefined ? { exe: expected.exe } : {}),
          ...(expected.path !== undefined ? { path: expected.path } : {}),
        }
      : stored;
    await this.connection.current().request('pane.respawn', {
      pane_id: term.paneId,
      command: COCKPIT_SHELL,
      args: this.shellArgs(id, spec),
      cwd: validateTerminalDir(spec.cwd),
    });
    term.recovered = false;
    this.detached.set(id, {
      sessionId: term.sessionId,
      paneId: term.paneId,
      nextSequence: term.nextSequence,
      recovered: false,
    });
    // The screen the renderer shows is the pane's own recorded one; only output after the respawn is new.
    this.startPolling(term);
    // While recovered the pane took no resize (see `resize`): the harness would otherwise run at the daemon's old
    // size until the next layout change. Send the size the terminal kept. A failure is logged there and does not
    // undo the resume (the process already runs).
    await this.resize(id, term.cols, term.rows).catch(() => undefined);
  }

  // The UI preference belongs to Cockpit, while the daemon owns durability.
  // Apply it before every create/list and before reattaching after an SSH bridge
  // reconnect, so a host never receives terminal bytes under a stale policy.
  private async configurePersistence(): Promise<void> {
    await this.connection
      .current()
      .request('mux.configure', {
        persist_scrollback: this.persistScrollback(),
        scrollback_lines: this.scrollbackLines(),
      });
  }

  /** Rebuild key-to-pane identity after an app restart before creating anything.
   *  Daemon topology is durable; this process-local map is not. */
  private async hydrateDetached(): Promise<void> {
    const listed = await this.connection
      .current()
      .request<{ sessions: ListedSession[] }>('session.list', {});
    this.rememberListed(listed.sessions);
  }

  /** Record each listed terminal pane's daemon identity under its key. An agent
   *  pane has no terminal: it is never a key to attach to, and the renderer must
   *  never open (and so attach) one for it. */
  private rememberListed(sessions: ListedSession[] | undefined): void {
    for (const session of sessions ?? []) {
      if (!session.key || session.kind === 'agent') continue;
      this.detached.set(session.key, {
        sessionId: session.session_id,
        paneId: session.pane_id,
        nextSequence: 1,
        recovered: session.exited,
      });
    }
  }

  private async reconfigureAndReattach(): Promise<void> {
    // `onAttached` also fires for the first channel. An opening terminal is
    // deliberately published before session.create so a close can cancel it;
    // it has no daemon identity yet and must not receive a competing attach.
    // Snapshot established panes before the first await so this initial-channel
    // handler cannot race a create that completes while mux.configure is in
    // flight and attach that new pane twice.
    const established = [...this.terminals.values()].filter(
      (term) => !term.closed && term.sessionId !== '',
    );
    if (established.length === 0) return;
    try {
      await this.configurePersistence();
    } catch {
      // The connection manager will retry and emit another attached epoch. Do
      // not reattach panes under a policy we could not establish.
      return;
    }
    let sessions: ListedSession[] | null = null;
    try {
      const inventory = await this.connection
        .current()
        .request<{ sessions: ListedSession[] }>('session.list', {});
      sessions = inventory.sessions ?? [];
    } catch {
      // Retain the previous session IDs as a safe fallback if inventory alone
      // is unavailable; the attach request still has its normal error path.
    }
    const sessionsByPane = new Map((sessions ?? []).map((session) => [session.pane_id, session]));
    for (const term of established) {
      const previousSessionId = term.sessionId;
      const recovered = sessionsByPane.get(term.paneId);
      if (recovered) {
        term.sessionId = recovered.session_id;
        term.paneId = recovered.pane_id;
        term.recovered = recovered.exited;
        this.detached.set(term.id, {
          sessionId: term.sessionId,
          paneId: term.paneId,
          nextSequence: term.nextSequence,
          recovered: term.recovered,
        });
      }
      void this.reattach(
        term,
        Boolean(recovered?.exited && recovered.session_id !== previousSessionId),
      );
    }
  }

  async open(opts: TerminalOpenOptions): Promise<TerminalHandle> {
    const id = opts.key ?? randomUUID();
    // An agent pane's key (`agent:<id>`) names a pane with no terminal: never attach to it or create a shell under it.
    if (agentIdOfPaneKey(id) !== null) throw new Error(`mux key ${id} is an agent pane and has no terminal`);
    if (this.retired.has(id)) {
      if (!opts.createIfMissing)
        throw new Error(`mux terminal ${id} was closed and cannot be reattached`);
      this.retired.delete(id);
    }
    const existing = this.terminals.get(id);
    if (existing) {
      // The child already ended and its catalog deletion is in flight. A
      // transient React remount must not attach this dead pane or turn it into
      // a new root before the authoritative destroy completes.
      if (existing.finalizingExit) return { id };
      if (existing.sessionId === '') {
        const opened = await existing.opening;
        if (!opened || existing.closed || this.terminals.get(id) !== existing)
          throw new Error(`mux terminal ${id} failed while opening`);
        return { id };
      }
      // A renderer reload creates a new terminal view while the main-process
      // manager deliberately keeps this live daemon pane. Re-attach so that
      // the new renderer receives a full seed instead of mounting blank.
      existing.cols = opts.cols;
      existing.rows = opts.rows;
      existing.cellWidth = opts.cellWidth ?? 0;
      existing.cellHeight = opts.cellHeight ?? 0;
      existing.rendererFeatures = [...(opts.rendererFeatures ?? [])];
      await this.connection.open();
      await this.configurePersistence();
      await this.attach(existing, opts.hydrateScrollback === true);
      return { id };
    }

    // Publish the opening generation before any asynchronous connection or
    // inventory work. A close/reopen can otherwise race the three awaits below
    // and leave a newly created daemon pane with no renderer owner.
    let settleOpening!: (opened: boolean) => void;
    const opening = new Promise<boolean>((resolve) => {
      settleOpening = resolve;
    });
    const term = freshMuxTerminal({
      id,
      sessionId: '',
      paneId: '',
      cwd: opts.cwd ?? this.createdCwd.get(id) ?? this.defaultCwd,
      cols: opts.cols,
      rows: opts.rows,
      cellWidth: opts.cellWidth ?? 0,
      cellHeight: opts.cellHeight ?? 0,
      rendererFeatures: opts.rendererFeatures ?? [],
      opening,
    });
    this.terminals.set(id, term);
    // Until this open knows its pane (found, or its session created), a `createWindow` waits for it. Run's private
    // session is no part of the terminal workspace.
    let sessionKnown: () => void = () => undefined;
    if (opts.kind !== 'run') {
      const pending = new Promise<void>((resolve) => {
        sessionKnown = resolve;
      });
      this.openCreates.add(pending);
      void pending.then(() => this.openCreates.delete(pending));
    }
    try {
      await this.connection.open();
      this.requireOpening(term);
      await this.configurePersistence();
      this.requireOpening(term);
      // A new renderer process has no in-memory detached map. Resolve a durable
      // daemon pane by its stable key before deciding to create a new session.
      await this.hydrateDetached();
      this.requireOpening(term);
      const detached = this.detached.get(id);
      if (detached) {
        term.sessionId = detached.sessionId;
        term.paneId = detached.paneId;
        term.nextSequence = detached.nextSequence;
        term.recovered = detached.recovered;
      }
      if (!detached) {
        // Run's private TTY uses the mux transport but is not part of the
        // project's interactive terminal workspace. Preserve the daemon-owned
        // terminal selection before creating it, then restore that selection
        // once its independent pane exists. Without this, opening Run makes
        // its one-pane logical session active and the Terminal panel appears
        // to lose all of the user's windows.
        const priorSelection = opts.kind === 'run' ? await this.activeMuxSelection() : null;
        // Rehydration is attach-only. A main-process restart does not retain
        // the local `retired` set, so inventory absence is the only durable
        // evidence that a pane was deliberately closed. Never turn that stale
        // restoration request into a new shell with the retired identity.
        if (this.movedAway.has(id)) throw new Error(`mux terminal ${id} moved to another project`);
        if (opts.createIfMissing === false)
          throw new Error(`mux terminal ${id} is absent and cannot be reattached`);
        const created = await this.connection
          .current()
          .request<CreateSessionResponse>('session.create', {
            command: COCKPIT_SHELL,
            args: this.shellArgs(id, opts.harness),
            cwd: opts.harness ? validateTerminalDir(opts.harness.cwd) : term.cwd,
            key: id,
            ...this.resumeField(opts.harness),
            ...(this.broadcastGroup ? { broadcast_group: this.broadcastGroup } : {}),
          })
          .catch((error: unknown) => {
            throw explainRecoveryConflict(error);
          });
        term.sessionId = created.session_id;
        term.paneId = created.pane_id;
        if (priorSelection) {
          await this.connection.current().request('pane.select', {
            session_id: priorSelection.sessionId,
            window_id: priorSelection.windowId,
            pane_id: priorSelection.paneId,
          });
        }
      }
      sessionKnown();
      this.requireOpening(term);
      await this.attach(term, opts.hydrateScrollback === true);
      this.requireOpening(term);
      settleOpening(true);
      this.createdCwd.delete(id);
      return { id };
    } catch (error) {
      sessionKnown();
      settleOpening(false);
      // Do not remove a successor that reused the same stable renderer key.
      if (this.terminals.get(id) === term) this.terminals.delete(id);
      throw error;
    }
  }

  async split(
    sourceId: string,
    id: string,
    direction: 'horizontal' | 'vertical' = 'horizontal',
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle> {
    const source = this.require(sourceId);
    if (this.terminals.has(id)) throw new Error(`mux terminal ${id} already exists`);
    await this.connection.open();
    await this.configurePersistence();
    const created = await this.connection.current().request<CreateSessionResponse>('pane.split', {
      pane_id: source.paneId,
      command: COCKPIT_SHELL,
      args: this.shellArgs(id, harness),
      cwd: harness ? validateTerminalDir(harness.cwd) : source.cwd,
      key: id,
      ...this.resumeField(harness),
      direction,
      ratio: 0.5,
    });
    return this.attachCreated(id, created, source);
  }

  async newWindow(
    sourceId: string,
    id: string,
    cwd?: string,
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle> {
    const source = this.require(sourceId);
    if (this.terminals.has(id)) throw new Error(`mux terminal ${id} already exists`);
    await this.connection.open();
    await this.configurePersistence();
    const created = await this.connection.current().request<CreateSessionResponse>('window.new', {
      session_id: source.sessionId,
      command: COCKPIT_SHELL,
      args: this.shellArgs(id, harness),
      cwd: harness ? validateTerminalDir(harness.cwd) : (cwd ?? source.cwd),
      key: id,
      ...this.resumeField(harness),
    });
    // The window's own directory is what a later split of it starts in, not the source window's.
    return this.attachCreated(id, created, harness || cwd === undefined ? source : { ...source, cwd });
  }

  /**
   * A new terminal window made by main for a create request that names its directory (`windows:create`): a shell,
   * or with `harness` that harness session (the caller guarded the spec; it runs in the spec's directory). No
   * renderer view exists for it yet, so nothing is attached. The window goes into the project's interactive
   * session (the one holding the daemon's selected terminal pane, else any terminal pane but Run's); with none it
   * is that session's first pane. The pane is remembered as detached, exactly as a pane listed after an app
   * restart, and the view that mounts for `id` attaches it through {@link open} (which never creates it again).
   */
  async createWindow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle> {
    if (agentIdOfPaneKey(id) !== null || id === MUX_RUN_KEY) throw new Error(`mux key ${id} cannot name a terminal window`);
    // One at a time (a failed create does not stop the next): the topology is read only after the create before
    // this one settled.
    const result = this.windowCreates.then(() => this.createWindowNow(id, cwd, harness));
    this.windowCreates = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async createWindowNow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle> {
    // A terminal open that is about to create its session: wait until it has, so this window joins that session.
    await Promise.all([...this.openCreates]);
    await this.connection.open();
    await this.configurePersistence();
    const client = this.connection.current();
    const topology = await client.request<TopologyResponse>('session.topology', {});
    const sessions = topology.sessions ?? [];
    const taken = sessions.some((s) => s.windows.some((w) => w.panes.some((p) => p.key === id)));
    if (taken || this.terminals.has(id) || this.detached.has(id) || this.retired.has(id) || this.movedAway.has(id))
      throw new Error(`mux terminal ${id} already exists`);
    const usable = (pane: TopologyPane): boolean => pane.kind !== 'agent' && pane.key !== MUX_RUN_KEY;
    const activeSession = sessions.find((s) => s.session_id === topology.active_session_id);
    const activeWindow = activeSession?.windows.find((w) => w.window_id === activeSession.active_window_id);
    const panes = sessions.flatMap((s) => s.windows.flatMap((w) => w.panes)).filter(usable);
    const source =
      activeWindow?.panes.find((p) => p.pane_id === activeWindow.active_pane_id && usable(p) && !p.exited) ??
      activeWindow?.panes.find((p) => usable(p) && !p.exited) ??
      panes.find((p) => !p.exited) ??
      panes[0];
    const directory = harness ? validateTerminalDir(harness.cwd) : cwd;
    const pane = {
      command: COCKPIT_SHELL,
      args: this.shellArgs(id, harness),
      cwd: directory,
      key: id,
      ...this.resumeField(harness),
    };
    const created = source
      ? await client.request<CreateSessionResponse>('window.new', { session_id: source.session_id, ...pane })
      : await client
          .request<CreateSessionResponse>('session.create', {
            ...pane,
            ...(this.broadcastGroup ? { broadcast_group: this.broadcastGroup } : {}),
          })
          .catch((error: unknown) => {
            throw explainRecoveryConflict(error);
          });
    this.detached.set(id, { sessionId: created.session_id, paneId: created.pane_id, nextSequence: 1, recovered: false });
    this.createdCwd.set(id, directory);
    return { id };
  }

  /** Whether agent panes are known to be unsupported on this connection (null: not asked yet). */
  agentPanesKnown(): boolean | null {
    return this.agentPanesSupported;
  }

  /**
   * Place an agent pane (no pty): a new window of the logical session `sessionId`, or a split of `paneId`; neither
   * addresses the project's active session. A daemon that answers the operation as unknown is remembered for this
   * connection and every later call refuses at once with {@link AgentPanesUnsupportedError} (nothing else fails).
   */
  async createAgentPane(req: {
    key: string;
    hostRef: string;
    sessionId?: string;
    paneId?: string;
    direction?: 'horizontal' | 'vertical';
    ratio?: number;
  }): Promise<AgentPanePlacement> {
    if (this.agentPanesSupported === false) throw new AgentPanesUnsupportedError();
    await this.connection.open();
    let created: CreateAgentPaneResponse;
    try {
      created = await this.connection.current().request<CreateAgentPaneResponse>('pane.createAgent', {
        key: req.key,
        host_ref: req.hostRef,
        ...(req.paneId ? { pane_id: req.paneId } : req.sessionId ? { session_id: req.sessionId } : {}),
        ...(req.paneId && req.direction ? { direction: req.direction } : {}),
        ...(req.paneId && req.ratio !== undefined ? { ratio: req.ratio } : {}),
      });
    } catch (error) {
      if (/unknown mux operation/i.test(error instanceof Error ? error.message : String(error))) {
        this.agentPanesSupported = false;
        throw new AgentPanesUnsupportedError();
      }
      throw explainRecoveryConflict(error);
    }
    this.agentPanesSupported = true;
    return {
      sessionId: created.session_id,
      paneId: created.pane_id,
      logicalSessionId: created.logical_session_id,
      windowId: created.window_id,
    };
  }

  async write(id: string, data: string, kind: TerminalWriteKind = 'input'): Promise<void> {
    const term = this.require(id);
    try {
      await this.connection.current().request('pane.write', {
        pane_id: term.paneId,
        client_id: this.clientId,
        data: Buffer.from(data),
        kind,
      });
    } catch (error) {
      this.handleRequestFailure(term, error);
      throw error;
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    const term = this.require(id);
    term.cols = cols;
    term.rows = rows;
    // A recovered pane whose process exited is a read-only screen: the daemon has no pty to resize, and the request
    // only failed (and logged) on every layout change. The size is kept for a resume.
    if (term.recovered) return;
    const generation = ++term.resizeGeneration;
    // Flex layout and WTerm's own grid reconciliation can report several
    // measurements in one event turn. Request ordering is not guaranteed by
    // every transport, so a stale width must never arrive after the final one
    // and leave a full-screen application (notably Neovim) at its old columns.
    term.resizeChain = term.resizeChain
      .catch(() => {
        // A failed old resize must not strand the latest geometry behind it.
      })
      .then(async () => {
        if (term.closed || generation !== term.resizeGeneration) return;
        try {
          await this.connection
            .current()
            .request('pane.resize', { pane_id: term.paneId, client_id: this.clientId, cols, rows });
        } catch (error) {
          this.handleRequestFailure(term, error);
          throw error;
        }
      });
    await term.resizeChain;
  }

  async setBroadcast(id: string, enabled: boolean): Promise<void> {
    const term = this.require(id);
    // Keys typed in another pane would reach grok as a prompt: its pane never receives broadcast input, so a
    // window's or session's broadcast (which reaches the panes whose own flag is on) skips it.
    if (enabled) {
      const pane = await this.topologyPane((candidate) => candidate.pane_id === term.paneId);
      if (heldSessionOfSpec(pane?.resume_spec)?.harness === 'grok') {
        throw new Error('input broadcast cannot be turned on for a grok terminal');
      }
    }
    await this.connection
      .current()
      .request('pane.broadcast', { pane_id: term.paneId, client_id: this.clientId, enabled });
  }

  async setBroadcastScope(id: string, scope: 'window' | 'session'): Promise<void> {
    const term = this.require(id);
    await this.connection
      .current()
      .request('session.broadcastScope', { session_id: term.sessionId, scope });
  }

  async scrollback(id: string, before: number, count: number): Promise<TerminalScrollbackLine[]> {
    // Scrollback is durable daemon state, not renderer-attachment state. In a
    // freshly relaunched app the topology may be visible before React has
    // mounted and attached every pane, so only a not-yet-mounted pane needs a
    // persisted inventory lookup. A live pane already has authoritative daemon
    // identity; re-listing beside its 20ms output poll adds unrelated RPCs to
    // the same single mux channel at the exact point a user reads history.
    let term: Pick<MuxTerminal, 'sessionId' | 'paneId' | 'nextSequence' | 'recovered'> | undefined =
      this.terminals.get(id);
    await this.connection.open();
    if (!term) {
      await this.configurePersistence();
      await this.hydrateDetached();
      term = this.detached.get(id);
    }
    if (!term) return [];
    const response = await this.connection
      .current()
      .request<ScrollbackResponse>('scrollback.query', {
        pane_id: term.paneId,
        client_id: this.clientId,
        before,
        count,
      });
    return response.lines ?? [];
  }

  onData(id: string, handler: TerminalDataHandler): () => void {
    const term = this.require(id);
    term.dataHandlers.add(handler);
    for (const data of term.buffered.splice(0)) handler(data);
    return () => term.dataHandlers.delete(handler);
  }

  onExit(id: string, handler: TerminalExitHandler): () => void {
    const term = this.require(id);
    term.exitHandlers.add(handler);
    return () => term.exitHandlers.delete(handler);
  }

  async close(id: string, opts?: { kill?: boolean }): Promise<void> {
    const term = this.terminals.get(id);
    // A natural child exit owns the destructive lifecycle until the daemon
    // confirms catalog deletion. Detaching it here would cancel the retry and
    // leave the exited pane visible in a later topology snapshot.
    if (term?.finalizingExit) return;
    if (term && !term.sessionId && opts?.kill) {
      // Cancel the opening generation first, then resolve any durable pane
      // carrying this stable key. A renderer can begin opening while a
      // recovered inventory exists; returning here would orphan that pane.
      term.closed = true;
      this.retired.add(id);
      this.stopPolling(term);
      this.terminals.delete(id);
      return this.close(id, opts);
    }
    if (!term) {
      // A window may be closed before any of its restored panes have mounted
      // in this main-process lifetime. Rebuild durable identity on demand so
      // that lifecycle routing never falls through as an unknown legacy tab.
      if (!this.detached.has(id)) {
        await this.connection.open();
        await this.hydrateDetached();
      }
      const detached = this.detached.get(id);
      // A restored but not-yet-visible pane has daemon identity in the
      // detached inventory, not in terminals. Closing its window must still
      // destroy it; otherwise the renderer removes the tab while the dormant
      // daemon pane survives as an orphan.
      if (detached && opts?.kill) {
        await this.connection
          .current()
          .request('session.destroy', { session_id: detached.sessionId });
        this.retired.add(id);
        this.detached.delete(id);
      }
      return;
    }
    // `open()` publishes a pending terminal before it knows a daemon session
    // identity. Closing in that interval cancels the generation; open observes
    // it before create/attach and leaves no empty-ID RPC behind.
    if (!term.sessionId) {
      term.closed = true;
      this.stopPolling(term);
      this.terminals.delete(id);
      return;
    }
    if (!opts?.kill) {
      term.closed = true;
      this.stopPolling(term);
      this.terminals.delete(id);
      this.detached.set(id, {
        sessionId: term.sessionId,
        paneId: term.paneId,
        nextSequence: term.nextSequence,
        recovered: term.recovered,
      });

      // A normal Cockpit tab close is an explicit detach, not a dead channel.
      // Retaining the daemon session identity still lets a later reopen reattach
      // without spawning another shell.
      await this.connection
        .current()
        .request('session.detach', { session_id: term.sessionId, client_id: this.clientId })
        .catch(() => {});
      return;
    }
    const resumePolling = this.canPoll(term);
    this.stopPolling(term);
    try {
      await this.connection.current().request('session.destroy', { session_id: term.sessionId });
    } catch (error) {
      if (resumePolling && this.terminals.get(id) === term && !term.closed) this.startPolling(term);
      throw error;
    }
    this.retired.add(id);
    term.closed = true;
    this.terminals.delete(id);
    this.detached.delete(id);
    this.emitExit(term, { code: 0, signal: null });
  }

  async listSessions(): Promise<string[]> {
    await this.connection.open();
    await this.configurePersistence();
    const listed = await this.connection
      .current()
      .request<{ sessions: ListedSession[] }>('session.list', {});
    this.rememberListed(listed.sessions);
    // Run has a retained mux tty for process output, but it is never an
    // interactive Terminal workspace tab. Keep its detached identity so a
    // Run panel can reattach after reload, while withholding it from the
    // renderer's terminal inventory (which otherwise selects keys[0]).
    return [...new Set([...this.detached.keys(), ...this.terminals.keys()])].filter(
      (key) => key !== MUX_RUN_KEY,
    );
  }

  async listMuxSessions(): Promise<MuxSessionInfo[]> {
    await this.connection.open();
    await this.configurePersistence();
    const listed = await this.connection
      .current()
      .request<{ sessions: ListedSession[] }>('session.list', {});
    return (listed.sessions ?? []).map((session) => ({
      sessionId: session.session_id,
      paneId: session.pane_id,
      key: session.key,
      exited: session.exited,
      broadcast: session.broadcast,
      pinned: session.pinned === true,
      attachedKind: session.attached_kind ?? null,
      logicalSessionId: session.logical_session_id ?? session.session_id,
      windowId: session.window_id ?? session.session_id,
      broadcastScope: session.broadcast_scope === 'session' ? 'session' : 'window',
      recoveryDiagnostic: session.recovery_diagnostic ?? null,
      kind: session.kind === 'agent' ? 'agent' : 'terminal',
      hostRef: session.host_ref ?? null,
    }));
  }

  async listMuxTopology(): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    await this.configurePersistence();
    const response = await this.connection
      .current()
      .request<TopologyResponse>('session.topology', {});
    return topologySnapshot(response);
  }

  /** Return the selected interactive mux leaf before creating a Run TTY. */
  private async activeMuxSelection(): Promise<MuxSelection | null> {
    const response = await this.connection.current().request<TopologyResponse>('session.topology', {});
    const session = response.sessions.find((candidate) => candidate.session_id === response.active_session_id);
    const window = session?.windows.find((candidate) => candidate.window_id === session?.active_window_id);
    const pane = window?.panes.find((candidate) => candidate.pane_id === window.active_pane_id);
    return session && window && pane
      ? { sessionId: session.session_id, windowId: window.window_id, paneId: pane.pane_id }
      : null;
  }

  async selectMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    const response = await this.connection
      .current()
      .request<TopologyResponse>('window.select', { session_id: sessionId, window_id: windowId });
    return topologySnapshot(response);
  }

  async selectMuxPane(
    sessionId: string,
    windowId: string,
    paneId: string,
  ): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    const response = await this.connection.current().request<TopologyResponse>('pane.select', {
      session_id: sessionId,
      window_id: windowId,
      pane_id: paneId,
    });
    return topologySnapshot(response);
  }

  async zoomMuxPane(
    sessionId: string,
    windowId: string,
    paneId: string | null,
  ): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    const response = await this.connection.current().request<TopologyResponse>('pane.zoom', {
      session_id: sessionId,
      window_id: windowId,
      ...(paneId ? { pane_id: paneId } : {}),
    });
    return topologySnapshot(response);
  }

  async resizeMuxSplit(
    sessionId: string,
    windowId: string,
    paneId: string,
    ratio: number,
  ): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    const response = await this.connection.current().request<TopologyResponse>('pane.resizeSplit', {
      session_id: sessionId,
      window_id: windowId,
      pane_id: paneId,
      ratio,
    });
    return topologySnapshot(response);
  }

  async destroyWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot> {
    await this.connection.open();
    // The mux connection handles requests serially. Quiesce all local output
    // polls before sending the lifecycle RPC: consulting topology first can
    // otherwise wait behind a poll that was itself queued before the close.
    // The atomic response is the authoritative survivor set, so reconcile
    // local handles only after that response arrives.
    const paused = [...this.terminals.values()].filter((term) => !term.closed);
    // The response is a catalog captured by window.destroy. It cannot describe
    // a pane that started opening after this call, nor can an empty opening
    // generation prove which daemon window it belongs to. Reconcile only the
    // exact, already-established handles that preceded the RPC.
    const establishedAtDestroy = new Map(
      [...this.terminals].filter(([, term]) => !term.closed && term.sessionId !== ''),
    );
    const detachedAtDestroy = new Map(this.detached);
    // `window.destroy` pauses every local stream so its mutation cannot sit
    // behind an obsolete output request. Only live, owned panes were polling
    // beforehand, though: recovered snapshots are read-only and stolen or
    // reconnecting panes intentionally remain quiescent. Remember that
    // eligibility before stopping timers; otherwise a close in one window can
    // turn a recovered survivor into an exited pane and erase its history.
    const resumePolling = new Set(paused.filter((term) => this.canPoll(term)));
    for (const term of paused) this.stopPolling(term);
    let response: TopologyResponse;
    try {
      response = await this.connection.current().request<TopologyResponse>('window.destroy', {
        session_id: sessionId,
        window_id: windowId,
      });
    } catch (error) {
      // A failed structural RPC must not freeze every surviving pane merely
      // because their polls were quiesced ahead of the request.
      for (const term of resumePolling) {
        if (!term.closed && this.terminals.get(term.id) === term) this.startPolling(term);
      }
      throw error;
    }
    const topology = topologySnapshot(response);
    const survivingSessionIDs = new Set(
      topology.sessions.flatMap((session) =>
        session.windows.flatMap((window) => window.panes.map((pane) => pane.sessionId)),
      ),
    );
    for (const [key, term] of establishedAtDestroy) {
      if (this.terminals.get(key) !== term) continue;
      if (survivingSessionIDs.has(term.sessionId)) {
        if (!resumePolling.has(term)) continue;
        this.startPolling(term);
      } else {
        this.retired.add(key);
        term.closed = true;
        this.stopPolling(term);
        this.terminals.delete(key);
        this.detached.delete(key);
      }
    }
    for (const [key, detached] of detachedAtDestroy) {
      if (this.detached.get(key) !== detached) continue;
      if (!survivingSessionIDs.has(detached.sessionId)) {
        this.retired.add(key);
        this.detached.delete(key);
      }
    }
    return topology;
  }

  /**
   * Move one window of this project to `targetProjectId` on the same daemon (`window.move`). The daemon
   * does it in one transaction and answers both projects' topologies. Its terminal panes leave this manager without an
   * exit (their shells live on in the other project, whose manager attaches them by key) and are never created again
   * here. Every live poll is paused around the request, as for `window.destroy`. A daemon that predates the operation
   * refuses with {@link MuxMoveUnsupportedError}.
   */
  async moveWindow(windowId: string, targetProjectId: string): Promise<MuxWindowMoved> {
    await this.connection.open();
    const paused = [...this.terminals.values()].filter((term) => !term.closed);
    const resumePolling = new Set(paused.filter((term) => this.canPoll(term)));
    for (const term of paused) this.stopPolling(term);
    let response: MoveWindowResponse;
    try {
      response = await this.connection.current().request<MoveWindowResponse>('window.move', {
        window_id: windowId,
        target_project_id: targetProjectId,
        // The Run panel's tty is not a workspace tab: it never moves, and its session is never the destination.
        private_keys: [MUX_RUN_KEY],
      });
    } catch (error) {
      for (const term of resumePolling) {
        if (!term.closed && this.terminals.get(term.id) === term) this.startPolling(term);
      }
      if (/unknown mux operation/i.test(error instanceof Error ? error.message : String(error))) {
        throw new MuxMoveUnsupportedError();
      }
      throw error;
    }
    const moved = new Set(response.moved_session_ids ?? []);
    const movedKeys: string[] = [];
    for (const term of paused) {
      if (this.terminals.get(term.id) !== term) continue;
      if (moved.has(term.sessionId)) {
        movedKeys.push(term.id);
        this.movedAway.add(term.id);
        term.closed = true;
        this.terminals.delete(term.id);
        this.detached.delete(term.id);
      } else if (resumePolling.has(term)) {
        this.startPolling(term);
      }
    }
    for (const [key, detached] of [...this.detached]) {
      if (!moved.has(detached.sessionId)) continue;
      movedKeys.push(key);
      this.movedAway.add(key);
      this.detached.delete(key);
    }
    return { source: topologySnapshot(response.source), target: topologySnapshot(response.target), movedKeys };
  }

  async destroySession(sessionId: string): Promise<void> {
    await this.connection.open();
    // Quiesce a matching live attachment before sending destruction. A pending
    // pane.output poll on that same client can otherwise keep the destructive
    // request behind an obsolete renderer-owned stream. This method is also
    // the authoritative path for recovered panes that exist only in topology.
    const live = [...this.terminals.values()].filter((term) => term.sessionId === sessionId);
    const detached = [...this.detached].filter(([, term]) => term.sessionId === sessionId);
    const resumePolling = new Set(live.filter((term) => this.canPoll(term)));
    for (const term of live) this.stopPolling(term);
    try {
      await this.connection.current().request('session.destroy', { session_id: sessionId });
    } catch (error) {
      // A rejected destructive RPC leaves the daemon pane alive. Restore its
      // exact former polling eligibility instead of stranding a visible
      // renderer or silently dropping its stable key.
      for (const term of resumePolling) {
        if (this.terminals.get(term.id) === term && !term.closed) this.startPolling(term);
      }
      throw error;
    }
    for (const term of live) {
      if (this.terminals.get(term.id) !== term) continue;
      this.retired.add(term.id);
      term.closed = true;
      this.stopPolling(term);
      this.terminals.delete(term.id);
      this.detached.delete(term.id);
      this.emitExit(term, { code: 0, signal: null });
    }
    for (const [key] of detached) {
      this.retired.add(key);
      this.detached.delete(key);
    }
  }

  async pinSession(sessionId: string, pinned: boolean): Promise<void> {
    await this.connection.current().request('session.pin', { session_id: sessionId, pinned });
  }

  /** Stop the daemon without allowing the reconnect manager to resurrect it. */
  async shutdown(): Promise<void> {
    await this.connection.open();
    await this.connection.current().request('mux.shutdown', {});
    this.closeAll();
    this.detached.clear();
    this.connection.close();
  }

  has(id: string): boolean {
    return this.terminals.has(id);
  }

  /** Whether a durable recovered/off-screen pane can still be closed via mux. */
  hasDetached(id: string): boolean {
    return this.detached.has(id);
  }

  closeAll(): void {
    for (const term of [...this.terminals.values()]) {
      // Shutdown is the one lifecycle that must cancel an automatic exit
      // finalization. Leaving its retry timer alive can reopen a connection
      // after the provider deliberately shut it down.
      if (term.finalizingExit) this.abandonExitFinalization(term);
      // A detach that cannot be sent (the channel is already gone) has nothing left to undo: the terminal is closed.
      else void this.close(term.id).catch(() => undefined);
    }
  }

  private async reattach(term: MuxTerminal, recoveredFromDaemonCrash = false): Promise<void> {
    if (term.closed || term.stolen) return;
    try {
      await this.attach(term);
      if (recoveredFromDaemonCrash && !term.closed) this.reportRecoveredDaemonExit(term);
    } catch (error) {
      if (isRecoveredExitedPane(error)) {
        this.reportRecoveredDaemonExit(term);
        return;
      }
      // The connection manager owns bounded retry and will invoke onAttached
      // with a fresh client. A request rejected by the dead bridge is not a
      // terminal-process exit, so retain the daemon-owned session identity.
      this.handleRequestFailure(term, error);
    }
  }

  private reportRecoveredDaemonExit(term: MuxTerminal): void {
    term.waitingForReconnect = false;
    this.stopPolling(term);
    this.emitData(
      term,
      '\r\n[terminal exited while Cockpit mux recovered from a daemon crash]\r\n',
    );
    this.emitExit(term, { code: null, signal: 'daemon-crash' });
  }

  /** Throw when a close or same-key successor superseded this open generation. */
  private requireOpening(term: MuxTerminal): void {
    if (term.closed || this.terminals.get(term.id) !== term)
      throw new Error(`mux terminal ${term.id} was closed while opening`);
  }

  private async attachCreated(
    id: string,
    created: CreateSessionResponse,
    source: Pick<MuxTerminal, 'cwd' | 'cols' | 'rows' | 'cellWidth' | 'cellHeight' | 'rendererFeatures'>,
  ): Promise<TerminalHandle> {
    const term = freshMuxTerminal({
      id,
      sessionId: created.session_id,
      paneId: created.pane_id,
      cwd: source.cwd,
      cols: source.cols,
      rows: source.rows,
      cellWidth: source.cellWidth,
      cellHeight: source.cellHeight,
      rendererFeatures: source.rendererFeatures,
      opening: Promise.resolve(true),
    });
    this.terminals.set(id, term);
    try {
      await this.attach(term);
      return { id };
    } catch (error) {
      // pane.split/window.new committed before the attachment. Keep that
      // identity instead of retrying the structural RPC with the same key;
      // retrying attachment is safe, creating a second pane is not.
      if (this.terminals.get(id) !== term || term.closed) throw error;
      this.pauseForReconnect(term);
      await this.reattach(term);
      return { id };
    }
  }

  private async attach(term: MuxTerminal, hydrateScrollback = false): Promise<void> {
    // Invalidate an old output request before waiting on session.attach. Its
    // rejection belongs to the previous bridge epoch and must not pause the
    // stream that this attachment is about to establish.
    this.stopPolling(term);
    const attached = await this.connection
      .current()
      .request<AttachSessionResponse>('session.attach', {
        session_id: term.sessionId,
        client_id: this.clientId,
        client_kind: 'cockpit',
        renderer_features: term.rendererFeatures,
        cols: term.cols,
        rows: term.rows,
        cell_width: term.cellWidth,
        cell_height: term.cellHeight,
      });
    term.waitingForReconnect = false;
    term.nextSequence = attached.resume_sequence ?? term.nextSequence;
    if (hydrateScrollback) await this.hydrateScrollback(term);
    if (attached.seed?.byteLength) this.emitData(term, attached.seed);
    if (attached.graphics_seed?.byteLength) this.emitData(term, attached.graphics_seed);
    if (!term.recovered) this.startPolling(term);
  }

  /**
   * A newly created WTerm core has no retained history. Restore bounded daemon
   * history before its active-screen seed; failures leave normal attachment
   * intact because the active screen is still authoritative for live input.
   */
  private async hydrateScrollback(term: MuxTerminal): Promise<void> {
    try {
      const response = await this.connection
        .current()
        .request<ScrollbackResponse>('scrollback.query', {
          pane_id: term.paneId,
          client_id: this.clientId,
          before: 0,
          count: HYDRATED_SCROLLBACK_ROWS,
        });
      const history = encodeScrollback(response.lines ?? []);
      if (history.byteLength) this.emitData(term, history);
    } catch {
      // History is an enhancement of a valid attach, not a reason to strand a
      // terminal when a pre-history daemon is encountered during recovery.
    }
  }

  private startPolling(term: MuxTerminal): void {
    if (!this.canPoll(term)) return;
    this.stopPolling(term);
    const generation = term.pollGeneration;
    const poll = (): void => {
      if (term.closed || term.pollGeneration !== generation) return;
      // current() intentionally throws while a dead bridge is between epochs.
      // Start the request in a promise turn so that race is handled exactly like
      // an asynchronous channel failure instead of escaping the poll timer.
      void Promise.resolve()
        .then(() =>
          this.connection.current().request<OutputResponse>('pane.output', {
            pane_id: term.paneId,
            client_id: this.clientId,
            from_sequence: term.nextSequence,
          }),
        )
        .then((response) => {
          if (term.closed || term.pollGeneration !== generation) return;
          for (const output of response.outputs ?? []) {
            term.nextSequence = Math.max(term.nextSequence, output.sequence + 1);
            this.emitData(term, output.data);
          }
          // A daemon response is capped at 8 MiB. An exited pane can therefore
          // still have later chunks after this response; keep polling until an
          // exited response is empty, which is the existing protocol's drain
          // boundary. Finalizing on the first exited response would discard a
          // large process's tail before it reached the renderer.
          if (response.exited && (response.outputs?.length ?? 0) === 0) this.finalizeExited(term);
        })
        .catch((error: unknown) => {
          if (!term.closed && term.pollGeneration === generation)
            this.handleRequestFailure(term, error);
        })
        .finally(() => {
          if (!term.closed && !term.finalizingExit && !term.waitingForReconnect && term.pollGeneration === generation)
            term.pollTimer = setTimeout(poll, OUTPUT_POLL_MS);
        });
    };
    poll();
  }

  private stopPolling(term: MuxTerminal): void {
    if (term.pollTimer) clearTimeout(term.pollTimer);
    term.pollTimer = null;
    term.pollGeneration += 1;
  }

  /** Whether this attachment was eligible to consume the live PTY stream. */
  private canPoll(term: MuxTerminal): boolean {
    return (
      term.sessionId !== '' &&
      term.paneId !== '' &&
      !term.closed &&
      !term.recovered &&
      !term.waitingForReconnect &&
      !term.stolen
    );
  }

  /**
   * Remove an exited daemon pane, then let Cockpit collapse its layout.
   *
   * The PTY exit and its catalog mutation are separate daemon operations. Do
   * not emit terminal-exit (which makes React discard the pane) until the
   * catalog deletion succeeds: a transient RPC failure used to leave an
   * invisible, orphaned window that reappeared on a later topology refresh.
   */
  private finalizeExited(term: MuxTerminal): void {
    if (term.closed || term.finalizingExit) return;
    term.finalizingExit = true;
    this.stopPolling(term);
    const destroyExited = async (): Promise<void> => {
      try {
        await this.connection.open();
        await this.connection.current().request('session.destroy', { session_id: term.sessionId });
      } catch (error) {
        // The daemon's exact runtime-session destroy is idempotent: a lost
        // successful response comes back as not-found on retry, which proves
        // this pane is already absent without ever addressing a sibling.
        if (isSessionNotFoundError(error)) {
          this.completeExited(term);
          return;
        }
        // Keep the pane's identity until its catalog deletion is confirmed.
        // The regular connection manager can recover between attempts; polling
        // remains stopped because the child itself has already exited.
        if (!term.closed && this.terminals.get(term.id) === term)
          term.finalizeTimer = setTimeout(() => void destroyExited(), EXIT_FINALIZE_RETRY_MS);
        return;
      }
      this.completeExited(term);
    };
    void destroyExited();
  }

  /** Retire a pane once the daemon has confirmed it is no longer addressable. */
  private completeExited(term: MuxTerminal): void {
    if (term.closed || this.terminals.get(term.id) !== term) return;
    if (term.finalizeTimer) clearTimeout(term.finalizeTimer);
    term.finalizeTimer = null;
    term.finalizingExit = false;
    term.closed = true;
    this.stopPolling(term);
    this.retired.add(term.id);
    this.terminals.delete(term.id);
    this.detached.delete(term.id);
    this.emitExit(term, { code: null, signal: null });
  }

  /** Cancel a pending exit retry during provider teardown without reopening it. */
  private abandonExitFinalization(term: MuxTerminal): void {
    if (term.finalizeTimer) clearTimeout(term.finalizeTimer);
    term.finalizeTimer = null;
    term.finalizingExit = false;
    term.closed = true;
    this.stopPolling(term);
    this.retired.add(term.id);
    this.terminals.delete(term.id);
    this.detached.delete(term.id);
  }

  /** A bridge error leaves the remote PTY alive; onAttached() will re-seed it. */
  private pauseForReconnect(term: MuxTerminal): void {
    if (term.closed) return;
    term.waitingForReconnect = true;
    this.stopPolling(term);
  }

  private handleRequestFailure(term: MuxTerminal, error: unknown): void {
    // A missing runtime pane is definitive, unlike a connection failure. Do
    // not restart its output poll: that would recurse immediately through the
    // same error and leave the renderer waiting forever for terminal-exit.
    if (isMissingMuxPaneError(error)) {
      this.completeExited(term);
      return;
    }
    // A visible-pane resize can legitimately arrive immediately after its
    // shell exits (for example, the rAF fit scheduled while switching mux
    // windows). This is terminal state, not a lost bridge. Keep polling so
    // pane.output can drain the final bytes and perform the authoritative
    // session.destroy; pausing here stranded the exited pane in topology.
    if (isRecoveredExitedPane(error) && !term.recovered) {
      this.startPolling(term);
      return;
    }
    if (error instanceof Error && /attached by another client/i.test(error.message)) {
      term.stolen = true;
      term.waitingForReconnect = true;
      this.stopPolling(term);
      this.emitData(
        term,
        '\r\n[session attached from another terminal; close and reopen this tab to take it back]\r\n',
      );
      return;
    }
    this.pauseForReconnect(term);
  }

  private emitData(term: MuxTerminal, data: TerminalData): void {
    if (term.dataHandlers.size === 0) {
      term.buffered.push(data);
      return;
    }
    for (const handler of term.dataHandlers) handler(data);
  }

  private emitExit(term: MuxTerminal, info: TerminalExitInfo): void {
    for (const handler of term.exitHandlers) handler(info);
  }

  private require(id: string): MuxTerminal {
    const term = this.terminals.get(id);
    if (!term) throw new Error(`RemoteProvider: unknown terminal id "${id}"`);
    return term;
  }
}

function isRecoveredExitedPane(error: unknown): boolean {
  return error instanceof Error && /mux pane is recovered and read-only/i.test(error.message);
}

function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof Error && /mux session not found/i.test(error.message);
}

function isMissingMuxPaneError(error: unknown): boolean {
  return error instanceof Error && /mux (pane|session) not found/i.test(error.message);
}

function topologySnapshot(response: TopologyResponse): MuxTopologySnapshot {
  return { epoch: response.epoch ?? 'legacy', revision: response.revision ?? 0, activeSessionId: response.active_session_id ?? null, sessions: (response.sessions ?? []).map((session) => ({
    sessionId: session.session_id,
    windowOrder: session.window_order ?? (session.windows ?? []).map((window) => window.window_id),
    activeWindowId: session.active_window_id ?? null,
    windows: (session.windows ?? []).map((window) => ({
      windowId: window.window_id,
      activePaneId: window.active_pane_id ?? null,
      zoomedPaneId: window.zoomed_pane_id ?? null,
      layout: topologyLayout(window.layout),
      panes: (window.panes ?? []).map((pane) => ({
        sessionId: pane.session_id,
        paneId: pane.pane_id,
        key: pane.key,
        exited: pane.exited,
		cols: pane.cols,
		rows: pane.rows,
		actualCols: pane.actual_cols ?? pane.cols,
		actualRows: pane.actual_rows ?? pane.rows,
        kind: pane.kind === 'agent' ? 'agent' : 'terminal',
        hostRef: pane.host_ref ?? null,
        ...(heldSessionOfSpec(pane.resume_spec)?.harness === 'grok' ? { vendor: 'grok' as const } : {}),
      })),
    })),
  })) };
}

function topologyLayout(node: RawTopologyLayoutNode | undefined): MuxTopologyLayoutNode | null {
  if (!node) return null;
  return {
    paneId: node.pane_id ?? null,
    direction: node.direction ?? null,
    ratio: node.ratio ?? null,
    first: topologyLayout(node.first),
    second: topologyLayout(node.second),
  };
}
