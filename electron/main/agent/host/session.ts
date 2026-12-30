/**
 * Harness-agnostic dispatcher for one session: owns the log, the pending
 * requests (first answer wins), the send queue and the run status. A command's
 * outcome is returned to whoever issued it; only what happened to the session
 * goes into the log.
 */
import type { CommandFrame } from '@shared/agent/hostProtocol';
import { clipAgentText, type AgentEvent, type AgentLogEntry, type AgentReply, type AgentRunState } from '@shared/agent/types';
import type { AgentPending } from '@shared/agent/fold';
import {
  AGENT_IMAGES_MAX,
  AGENT_IMAGES_TOTAL_MAX_BYTES,
  base64Bytes,
  imageRefs,
  imagesPhrase,
  type AgentImage,
} from '@shared/agent/images';
import { ChangeDirectoryStranded, type HarnessAdapter, type StartOptions } from './adapter';
import { checkSessionTitle } from '@shared/agent/sessionTitle';
import { EventLog } from './log';
import { shortReason } from './historyFailure';

export type SessionCommand = CommandFrame extends infer C ? (C extends CommandFrame ? Omit<C, 'id'> : never) : never;

/** Prompts held while a turn runs; more are refused. */
export const QUEUE_LIMIT = 20;
/** Messages whose rewind point is still awaited (a harness that never reports one leaves its entries here). */
const AWAITING_POINT_LIMIT = 100;
/** How many messages that left the queue are remembered, so a late cancel says what became of them. */
const LEFT_QUEUE_MEMORY = 100;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const OK: AgentReply = { ok: true };
const refused = (error: string): AgentReply => ({ ok: false, error });
/** Refused before anything is queued: the harness, or the model in use, takes no images. */
export const IMAGES_REFUSED = 'This session cannot take images with the model in use';
/** Refused while another queued message is on its way into the running turn. */
export const STEER_BUSY = 'A message is already being added to the running turn: try again when it has been';
/** Refused once the session is moving to another directory (`cd`): it is restarted there next. */
export const MOVING = 'The session is moving to another directory';
/** The notice of a move the harness could not take back (`ChangeDirectoryStranded`): the session was stopped. */
export const CD_STRANDED_CODE = 'cd-stranded';

interface Queued {
  id: string;
  text: string;
  /** The images that go with it; their bytes stay here and go to the harness only. */
  images?: AgentImage[];
}

/** A `user` event for a message that was sent: the images as refs (type, size, name, main's thumbnail), never bytes. */
const userEvent = (q: Pick<Queued, 'text' | 'images'>): AgentEvent => ({
  type: 'user',
  text: q.text,
  ...(q.images?.length ? { images: imageRefs(q.images) } : {}),
});

/** What separates the texts of queued messages sent together as one message. */
export const QUEUE_BATCH_SEPARATOR = '\n';

/**
 * A queued message that is a command to the harness rather than words to the model: its text starts (after spaces)
 * with `/` (a slash command, a skill, a prompt template, a Codex `/review`, an agy command) or `!` (a shell escape a
 * harness without one gets as text). Each harness reads a command only at the very start of a message, and reads the
 * whole message as its arguments, so a command is never joined to another message: it is sent as a turn of its own.
 */
export const isQueuedCommand = (text: string): boolean => /^\s*[/!]/.test(text);

/** Several queued messages as the one message sent for them: the texts joined in queue order, the images in order. */
function joinBatch(batch: readonly Queued[]): Pick<Queued, 'text' | 'images'> {
  const images = batch.flatMap((q) => q.images ?? []);
  return { text: batch.map((q) => q.text).join(QUEUE_BATCH_SEPARATOR), ...(images.length ? { images } : {}) };
}

const imageBytes = (images: readonly AgentImage[] | undefined): number => (images ?? []).reduce((n, i) => n + (base64Bytes(i.data) ?? 0), 0);

export class HostSession {
  private readonly pending = new Map<string, AgentPending>();
  /** Messages waiting for the turn to end, oldest first; each published as `queue` until it leaves. */
  private readonly queue: Queued[] = [];
  private queueSeq = 0;
  /** The ids last published in a `queue` event, so an unchanged queue is not published again. */
  private publishedQueue = '';
  /** What became of recent messages that left the queue, by id. */
  private readonly leftQueue = new Map<string, 'sent' | 'cancelled'>();
  private turnRunning = false;
  private ready = false;
  /** A rewind is being applied: nothing is sent until it ends. */
  private rewinding = false;
  /**
   * Goal changes (set, clear, resume) sent to the adapter and not answered yet. A set or resume can start a turn of its
   * own once codex takes it, so a rewind apply is refused while one is in flight, as a goal change is during an apply.
   */
  private goalChanges = 0;
  /** A compact command sent to the adapter and not answered yet: nothing is added to a turn while it goes. */
  private compacting = false;
  /**
   * Queued messages handed the adapter's `steer` and not answered yet (Send now, Send all now). While one is on its
   * way nothing else is sent, steered, rewound, compacted or run: the turn may end meanwhile, and a refused steer
   * puts its messages back where they were, so nothing may go ahead of them.
   */
  private steering = 0;
  /**
   * A `cd` handed the adapter: its directory and its answer (pending while the harness moves; once it moved, the
   * harness is about to be restarted there). Every command but `stop` and `cd` is refused from here, so nothing starts
   * a turn that the restart would cut. A `cd` to the same directory gets the same answer (main asks again when it got
   * none, or when its restart failed); a `cd` elsewhere goes to the harness only once this one moved. Cleared only
   * when the adapter refused the move (nothing changed: back to the move before it, if any).
   */
  private move: { path: string; settled: boolean; reply: Promise<AgentReply> } | null = null;
  /**
   * The log sequences of the `user` events of messages handed the adapter whose rewind point it has not reported yet.
   * The adapter is given the sequence with the message and names it with the point, so a point that arrives late (a
   * Codex `turn/start` answer after its turn ended and the next message was sent) still goes on its own row.
   */
  private readonly awaitingPoint = new Set<number>();
  private state: AgentRunState = 'starting';
  /** The harness is going or gone; it resolves once its processes have exited. */
  private ending: Promise<void> | null = null;
  private stopped: Promise<void> | null = null;
  /** The one explicit stop, shared by every `stop` command; commands are refused from its start. */
  private stopRequest: Promise<AgentReply> | null = null;

  constructor(
    private readonly adapter: HarnessAdapter,
    private readonly out: (entry: AgentLogEntry) => void,
    /** The session was stopped (or the host failed): the process may exit. */
    private readonly onStopped: (code: number) => void,
    readonly log: EventLog,
  ) {}

  get status(): AgentRunState {
    return this.state;
  }

  async start(
    cwd: string,
    resume?: string,
    onSpawn?: (pid: number) => void,
    broker?: StartOptions['broker'],
    permissions?: StartOptions['permissions'],
  ): Promise<void> {
    this.publish({ type: 'status', state: 'starting' });
    try {
      await this.adapter.start(
        {
          cwd,
          ...(resume ? { resume } : {}),
          ...(onSpawn ? { onSpawn } : {}),
          ...(broker ? { broker } : {}),
          ...(permissions ? { permissions } : {}),
        },
        (e) => this.fromAdapter(e),
      );
    } catch (err) {
      if (!this.ending) this.publish({ type: 'error', message: errorText(err) });
      // The host stays, so a client that attaches later still sees why.
      await this.end();
      return;
    }
    if (this.ending) return;
    this.ready = true;
    this.updateState();
    this.drain();
  }

  /** A notice of the host's own. */
  note(level: 'info' | 'warn', code: string, text: string): void {
    if (this.state !== 'ended') this.publish({ type: 'notice', level, code, text });
  }

  async handle(cmd: SessionCommand): Promise<AgentReply> {
    if (cmd.op === 'stop') return (this.stopRequest ??= this.explicitStop());
    if (this.ending || this.stopRequest) return refused('the session has ended');
    if (this.move && cmd.op !== 'cd') return refused(MOVING);
    switch (cmd.op) {
      case 'send': {
        if (this.queue.length >= QUEUE_LIMIT) {
          return refused(`Message not queued: ${QUEUE_LIMIT} are already waiting`);
        }
        if (cmd.images?.length && !this.takesImages()) return refused(IMAGES_REFUSED);
        // Never sent whatever the state: refused now, never queued (it would wait at the head, refused on every try).
        const never = this.adapter.refusesMessage?.(cmd.text) ?? null;
        if (never) return refused(never);
        this.queue.push({ id: `q${(this.queueSeq += 1)}`, text: cmd.text, ...(cmd.images?.length ? { images: cmd.images } : {}) });
        const waits = this.turnRunning || !this.ready || this.rewinding || this.steering > 0;
        if (waits) this.publishQueue();
        this.drain();
        if (!waits) return OK;
        return { ok: true, note: this.rewinding ? 'Message queued until the rewind ends' : 'Message queued until the current turn ends' };
      }
      case 'queue-cancel': {
        const at = this.queue.findIndex((q) => q.id === cmd.queueId);
        if (at < 0) {
          const left = this.leftQueue.get(cmd.queueId);
          return refused(
            left === 'sent'
              ? 'That message was already sent'
              : left === 'cancelled'
                ? 'That message was already taken back'
                : 'That message is not queued',
          );
        }
        const [taken] = this.queue.splice(at, 1);
        this.forget(taken!.id, 'cancelled');
        this.publishQueue();
        return { ok: true, text: taken!.text, ...(taken!.images ? { images: taken!.images } : {}) };
      }
      case 'queue-send-now': {
        const at = this.queue.findIndex((q) => q.id === cmd.queueId);
        if (at < 0) {
          const left = this.leftQueue.get(cmd.queueId);
          return refused(left === 'sent' ? 'That message was already sent' : left === 'cancelled' ? 'That message was already taken back' : 'That message is not queued');
        }
        if (this.steering > 0) return refused(STEER_BUSY);
        if (!this.turnRunning) {
          // Nothing to steer: it goes first and starts the next turn.
          const [item] = this.queue.splice(at, 1);
          this.queue.unshift(item!);
          this.publishQueue();
          this.drain();
          return OK;
        }
        // A running turn takes it in as it goes; the turn is never interrupted.
        if (!this.adapter.steer || !this.adapter.capabilities().steer) {
          return refused('This harness cannot take a message into a running turn; it is sent when the turn ends');
        }
        if (this.queue[at]!.images && !this.takesImages()) return refused(IMAGES_REFUSED);
        const before = new Set(this.queue.slice(0, at).map((q) => q.id));
        const [item] = this.queue.splice(at, 1);
        this.forget(item!.id, 'sent');
        this.publishQueue();
        const failed = await this.steerQueued([item!], before);
        return failed === null ? OK : refused(`Could not add it to the running turn: ${failed}`);
      }
      case 'queue-send-all-now':
        return this.sendAllNow();
      case 'interrupt':
        if (!this.turnRunning && this.pending.size === 0 && this.adapter.interruptsWhenIdle !== true) return OK;
        try {
          await this.adapter.interrupt();
        } catch (err) {
          return refused(`Interrupt failed: ${errorText(err)}`);
        }
        return OK;
      case 'model':
        try {
          await this.adapter.setModel(cmd.model);
        } catch (err) {
          return refused(`Could not change the model: ${errorText(err)}`);
        }
        return OK;
      case 'rename': {
        // The one title rule for every harness (defense in depth: the renderer, main and the parser already cleaned it).
        const checked = checkSessionTitle(cmd.name);
        if ('refused' in checked) return refused(checked.text);
        try {
          await this.adapter.rename(checked.title);
        } catch (err) {
          return refused(`Could not rename the session: ${errorText(err)}`);
        }
        return OK;
      }
      case 'compact':
        if (!this.adapter.compact || this.adapter.capabilities().compact !== true) {
          return refused('This session cannot compact from the pane');
        }
        // The harness reports the compaction as a turn of its own; one already running would be cut into.
        if (cmd.instructions && this.adapter.capabilities().compactInstructions !== true) {
          return refused('This session compacts without instructions');
        }
        if (this.turnRunning || !this.ready) return refused('A turn is running: compact when it has ended');
        if (this.rewinding) return refused('A rewind is running: compact when it has ended');
        if (this.steering > 0) return refused('A message is being added to the turn: compact when it has been');
        this.compacting = true;
        try {
          await (cmd.instructions ? this.adapter.compact(cmd.instructions) : this.adapter.compact());
        } catch (err) {
          return refused(`Could not compact the conversation: ${errorText(err)}`);
        } finally {
          this.compacting = false;
        }
        return OK;
      case 'goal': {
        if (!this.adapter.goal || this.adapter.capabilities().goal !== true) return refused('This session cannot hold a goal');
        if (cmd.action === 'resume' && this.adapter.capabilities().goalResume !== true) return refused('This session cannot resume a goal');
        // A goal set or resume can start a turn of its own, which would cut into the rewind.
        if (this.rewinding) return refused('A rewind is running: change the goal when it has ended');
        const changes = cmd.action !== 'get';
        if (changes) this.goalChanges += 1;
        try {
          const note = await this.adapter.goal(cmd.action, cmd.action === 'set' ? cmd.objective : undefined);
          return { ok: true, note };
        } catch (err) {
          return refused(errorText(err));
        } finally {
          if (changes) this.goalChanges -= 1;
        }
      }
      case 'earlier-history':
        if (!this.adapter.earlierHistory || this.adapter.capabilities().earlierHistory !== true) {
          return refused('This session cannot show earlier items');
        }
        try {
          await this.adapter.earlierHistory();
        } catch (err) {
          return refused(`Could not show earlier items: ${shortReason(errorText(err))}`);
        }
        return OK;
      case 'setting':
        try {
          await this.adapter.setSetting(cmd.setting, cmd.value);
        } catch (err) {
          return refused(`Could not change the setting: ${errorText(err)}`);
        }
        return OK;
      case 'mcp':
        if (cmd.action === 'sign-in' && this.adapter.capabilities().mcpSignIn !== true) {
          return refused('This session cannot sign in to an MCP server from the pane');
        }
        try {
          await this.adapter.mcpAction(cmd.server, cmd.action);
        } catch (err) {
          return refused(`Could not ${cmd.action === 'sign-in' ? 'sign in to' : cmd.action} ${cmd.server}: ${errorText(err)}`);
        }
        return OK;
      case 'files': {
        if (!this.adapter.searchFiles || this.adapter.capabilities().fileMentions !== true) {
          return refused('This session cannot search its files for a mention');
        }
        try {
          const found = await this.adapter.searchFiles(cmd.query);
          return { ok: true, files: found.files, truncated: found.truncated };
        } catch (err) {
          return refused(`Could not search the files: ${errorText(err)}`);
        }
      }
      case 'subagent-stop':
        if (!this.adapter.stopSubagent || this.adapter.capabilities().stopSubagent !== true) {
          return refused('This session cannot stop one subagent');
        }
        try {
          await this.adapter.stopSubagent(cmd.itemId);
        } catch (err) {
          return refused(`Could not stop the subagent: ${errorText(err)}`);
        }
        return OK;
      case 'task-stop':
        if (!this.adapter.stopTask || this.adapter.capabilities().stopBackground !== true) {
          return refused('This session cannot stop a background command');
        }
        try {
          await this.adapter.stopTask(cmd.itemId);
        } catch (err) {
          return refused(`Could not stop the background command: ${errorText(err)}`);
        }
        return OK;
      case 'background-stop':
        if (!this.adapter.stopAll || this.adapter.capabilities().stopBackground !== true) {
          return refused('This session cannot stop its background work');
        }
        try {
          await this.adapter.stopAll();
        } catch (err) {
          return refused(`Could not stop the background work: ${errorText(err)}`);
        }
        return OK;
      case 'send-now-withdraw':
        if (!this.adapter.withdraw || this.adapter.capabilities().withdrawSendNow !== true) {
          return refused('This session cannot withdraw a message');
        }
        try {
          await this.adapter.withdraw(cmd.sendId);
        } catch (err) {
          return refused(`Could not withdraw the message: ${errorText(err)}`);
        }
        return OK;
      case 'shell':
        return this.shell(cmd.command, cmd.excludeFromContext === true);
      case 'cd':
        return this.changeDirectory(cmd.path);
      case 'rewind':
        return this.rewind(cmd);
      case 'approve':
      case 'answer':
      case 'decline':
        return this.settle(cmd);
    }
  }

  /**
   * The user's own shell command (main checked the confirm and the consent). Never queued and never inside another turn:
   * refused while one runs (Pi would hold its result until the run ends, Codex would put it into the running turn), so
   * nothing runs later on its own. The session is running from here until the adapter's turn for it ends, so a message
   * sent meanwhile waits in the queue.
   */
  private async shell(command: string, excludeFromContext: boolean): Promise<AgentReply> {
    const caps = this.adapter.capabilities().shell;
    if (!this.adapter.shell || !caps) return refused('This session cannot run shell commands');
    if (caps.refusal) return refused(caps.refusal);
    if (excludeFromContext && !caps.excludeFromContext) return refused("This harness keeps a shell command's output in the conversation: use a single !");
    if (!this.ready) return refused('The session is not ready yet: run the command when it is');
    if (this.turnRunning) return refused('A turn is running: run the command when it has ended');
    // A command could change files Claude is restoring, or cut into codex's revert.
    if (this.rewinding) return refused('A rewind is running: run the command when it has ended');
    if (this.steering > 0) return refused('A message is being added to the turn: run the command when it has been');
    // Its own turn from here: a message sent while the harness takes the command waits for it, as for any turn.
    this.turnRunning = true;
    this.updateState();
    try {
      await this.adapter.shell(command, { excludeFromContext });
    } catch (err) {
      this.turnRunning = false;
      this.updateState();
      this.drain();
      return refused(`Could not run the command: ${errorText(err)}`);
    }
    return OK;
  }

  /**
   * The first step of a `/cd` (main checked the directory's consent and restarts the harness there next): the harness
   * moves itself and its session record, only while nothing runs, waits or is queued. From the hand-off on, every
   * command but `stop` and `cd` is refused (`move`); a refused move changes nothing and the session goes on. The same
   * directory asked again gets the first answer, so main may repeat a `cd` whose answer it never got. A harness that
   * moved elsewhere than asked and could not be moved back (`ChangeDirectoryStranded`) is stopped here: it never goes
   * on in a directory main did not check.
   */
  private async changeDirectory(path: string): Promise<AgentReply> {
    const prev = this.move;
    if (prev?.path === path) return prev.reply;
    if (prev && !prev.settled) return refused(MOVING);
    const adapter = this.adapter;
    if (!adapter.changeDirectory || adapter.capabilities().changeDirectory !== 'relocate') {
      return refused('This session cannot move to another directory');
    }
    if (!this.ready || this.turnRunning || this.pending.size > 0 || this.queue.length > 0 || this.steering > 0) {
      return refused('Change the directory only while the session is idle, with nothing waiting or queued');
    }
    if (this.rewinding || this.compacting || this.goalChanges > 0) {
      return refused('Change the directory once the rewind, compaction or goal change has ended');
    }
    const move = { path, settled: false, reply: Promise.resolve(OK) };
    this.move = move;
    move.reply = (async (): Promise<AgentReply> => {
      try {
        await adapter.changeDirectory!(path);
        move.settled = true;
        return OK;
      } catch (err) {
        // Nothing changed: back to the move before this one (still owed its restart), or to none.
        if (this.move === move) this.move = prev;
        if (err instanceof ChangeDirectoryStranded) {
          this.note('warn', CD_STRANDED_CODE, err.message);
          await (this.stopRequest ??= this.explicitStop());
        }
        return refused(errorText(err));
      }
    })();
    return move.reply;
  }

  /**
   * A dry run or an apply of a rewind, only while nothing runs, waits or is queued (the harness would cut into a
   * running turn: codex interrupts it). While an apply runs, messages wait for it.
   */
  private async rewind(cmd: Extract<SessionCommand, { op: 'rewind' }>): Promise<AgentReply> {
    if (!this.adapter.rewind || !this.adapter.capabilities().rewind) return refused('This session cannot rewind');
    if (this.rewinding) return refused('A rewind is already running');
    if (!this.ready || this.turnRunning || this.pending.size > 0 || this.queue.length > 0 || this.steering > 0) {
      return refused('Rewind only while the session is idle, with nothing waiting or queued');
    }
    const apply = cmd.mode === 'apply';
    // A goal change codex has not answered yet may start a turn of its own in the middle of the apply.
    if (apply && this.goalChanges > 0) return refused('A goal change is running: rewind when it has ended');
    if (apply) this.rewinding = true;
    try {
      const rewind = await this.adapter.rewind(cmd.point, cmd.mode, cmd.mode === 'apply' ? cmd.expect : undefined);
      return { ok: true, rewind };
    } catch (err) {
      return refused(errorText(err));
    } finally {
      if (apply) {
        this.rewinding = false;
        this.drain();
      }
    }
  }

  /**
   * The command that ends a broker session itself; a view that is merely lost or closed
   * ends in `stop()` and leaves the session in the helper. A broker that is already gone
   * counts as stopped; any other failure leaves the session as it is.
   */
  private async explicitStop(): Promise<AgentReply> {
    try {
      await this.adapter.stopSession?.();
    } catch (err) {
      if (!/no such broker/.test(errorText(err))) {
        this.stopRequest = null;
        return refused(`Could not stop the session: ${errorText(err)}`);
      }
    }
    await this.stop(0);
    return OK;
  }

  /** Something broke inside the host: say so, end the session and let the process exit. */
  fail(message: string): Promise<void> {
    if (!this.ending) this.publish({ type: 'error', message });
    return this.stop(1);
  }

  /** Explicit stop: decline what is pending, stop the harness, then let the process exit. */
  stop(code = 0): Promise<void> {
    this.stopped ??= this.end().then(() => this.onStopped(code));
    return this.stopped;
  }

  /** Stop the harness and say so. Resolves once its processes are gone. */
  private end(): Promise<void> {
    this.ending ??= (async () => {
      try {
        await this.adapter.stop();
      } catch {
        /* the harness is already gone */
      }
      this.pending.clear();
      // Nothing waiting can be sent any more; the view clears its copy on `ended`.
      this.queue.length = 0;
      this.state = 'ended';
      this.publish({ type: 'status', state: 'ended' });
    })();
    return this.ending;
  }

  private settle(cmd: Extract<SessionCommand, { op: 'approve' | 'answer' | 'decline' }>): AgentReply {
    const request = this.pending.get(cmd.requestId);
    if (!request) return refused('That request was already resolved');
    try {
      if (cmd.op === 'approve') {
        if (request.type !== 'approval' || !request.choices.some((c) => c.id === cmd.choiceId)) {
          throw new Error('not one of the choices of this request');
        }
        this.adapter.approve(cmd.requestId, cmd.choiceId, cmd.message);
      } else if (cmd.op === 'answer') {
        if (request.type !== 'question') throw new Error('this request is not a question');
        this.adapter.answer(cmd.requestId, cmd.answers);
      } else {
        this.adapter.decline(cmd.requestId);
      }
    } catch (err) {
      return refused(`Could not answer: ${errorText(err)}`);
    }
    this.fromAdapter({
      type: 'resolved',
      requestId: cmd.requestId,
      outcome: cmd.op === 'decline' ? 'declined' : 'answered',
      ...(cmd.op === 'approve' ? { choiceId: cmd.choiceId } : {}),
    });
    return OK;
  }

  private fromAdapter(event: AgentEvent): void {
    if (this.state === 'ended') return;
    if (event.type === 'status') {
      // Run status is derived here; an adapter only reports detail or the end.
      if (event.state === 'ended') {
        if (event.detail) this.publish({ type: 'status', state: this.state, detail: event.detail });
        void this.end();
      }
      return;
    }
    if (event.type === 'resolved' && !this.pending.delete(event.requestId)) return;
    if (event.type === 'rewind-point') {
      // On the row of the message it names, once; a point that names no message outstanding goes nowhere.
      if (event.at === undefined || !this.awaitingPoint.delete(event.at)) return;
      this.publish({ type: 'rewind-point', point: event.point, at: event.at });
      return;
    }
    if (event.type === 'approval' || event.type === 'question') this.pending.set(event.requestId, event);
    if (event.type === 'turn') this.turnRunning = event.phase === 'started';
    this.publish(event);
    if (event.type === 'turn' || event.type === 'approval' || event.type === 'question' || event.type === 'resolved') {
      this.updateState();
      if (event.type === 'turn' && event.phase === 'ended') this.drain();
    }
  }

  /**
   * Send what waits as the next turn: every queued message from the head up to the first command (a command alone),
   * as ONE message (`joinBatch`) with one `user` row and one rewind point, the queue publishing once. Returns how
   * many messages were handed the adapter.
   */
  private drain(): number {
    if (!this.ready || this.turnRunning || this.ending || this.rewinding || this.steering > 0 || this.queue.length === 0) return 0;
    const batch = this.takeBatch(false);
    if (batch.length === 0) {
      this.publishQueue();
      return 0;
    }
    const message = joinBatch(batch);
    const at = this.publish(userEvent(message));
    this.awaitingPoint.add(at);
    if (this.awaitingPoint.size > AWAITING_POINT_LIMIT) this.awaitingPoint.delete(this.awaitingPoint.values().next().value!);
    // After the row, so a view never shows the messages in neither place.
    this.publishQueue();
    this.turnRunning = true;
    this.updateState();
    try {
      if (message.images) this.adapter.send(message.text, message.images, at);
      else this.adapter.send(message.text, undefined, at);
    } catch (err) {
      // Refused before it reached the harness: the messages go back to the front, still the user's to edit or
      // cancel, and are tried again on the next send or turn end (never at once: the same refusal would repeat).
      this.awaitingPoint.delete(at);
      for (const q of batch) this.leftQueue.delete(q.id);
      this.queue.unshift(...batch);
      this.turnRunning = false;
      this.publish({ type: 'error', message: clipAgentText(`${errorText(err)}. ${batch.length > 1 ? 'They are' : 'It is'} back in the queue.`) });
      this.publishQueue();
      this.updateState();
      return 0;
    }
    return batch.length;
  }

  /**
   * Take the messages that go together from the head of the queue, marked sent: a command alone, else the plain
   * messages up to the next command, as long as their images together stay within one message's limits (count and
   * bytes; the first always goes). For a turn (`steer` false) a message whose images the model in use cannot take is
   * dropped with an error that keeps its text, as it was before batching; for a running turn (`steer`) the run ends
   * before it, and before any command.
   */
  private takeBatch(steer: boolean): Queued[] {
    const batch: Queued[] = [];
    let count = 0;
    let bytes = 0;
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      const command = isQueuedCommand(head.text);
      if (command && (steer || batch.length > 0)) break;
      if (head.images && !this.takesImages()) {
        if (steer) break;
        // The model changed while it waited: nothing is sent without its images, and its text is not lost.
        this.queue.shift();
        this.forget(head.id, 'sent');
        this.publish({
          type: 'error',
          message: clipAgentText(
            `A queued message with ${imagesPhrase(head.images.length)} was not sent: ${IMAGES_REFUSED.toLowerCase()}. Its text: ${head.text}`,
          ),
        });
        continue;
      }
      const n = head.images?.length ?? 0;
      const b = imageBytes(head.images);
      if (batch.length > 0 && (count + n > AGENT_IMAGES_MAX || bytes + b > AGENT_IMAGES_TOTAL_MAX_BYTES)) break;
      this.queue.shift();
      this.forget(head.id, 'sent');
      batch.push(head);
      count += n;
      bytes += b;
      if (command) break;
    }
    return batch;
  }

  /**
   * Add every queued message that can go together (the plain ones before the first command, within the image
   * limits) to the running turn as ONE message, never interrupting it. A refusal leaves the queue as it was; the
   * reply's `sent` counts the messages that went.
   */
  private async sendAllNow(): Promise<AgentReply> {
    if (this.queue.length === 0) return refused('No message is queued');
    if (this.rewinding) return refused('A rewind is running: the queued messages are sent when it ends');
    if (!this.ready) return refused('The session is not ready yet: the queued messages are sent when it is');
    if (this.steering > 0) return refused(STEER_BUSY);
    // Nothing to steer (the turn ended, say, after a send refused before it started): what can go together starts the
    // next turn now. Counts only the messages handed the harness, never one dropped for its images.
    if (!this.turnRunning) {
      const sent = this.drain();
      // Handed nothing while messages still wait: the harness refused them before they started (the error says why).
      if (sent === 0 && this.queue.length > 0) return refused('The queued messages could not be sent: they are back in the queue');
      return { ok: true, sent };
    }
    if (!this.adapter.steer || !this.adapter.capabilities().steer) {
      return refused('This harness cannot take a message into a running turn; it is sent when the turn ends');
    }
    if (this.compacting) return refused('A compaction is running: the queued messages are sent when it ends');
    if (this.goalChanges > 0) return refused('A goal change is running: the queued messages are sent when it ends');
    const head = this.queue[0]!;
    if (isQueuedCommand(head.text)) return refused('The next queued message is a command: it is sent as its own turn when this turn ends');
    if (head.images && !this.takesImages()) return refused(IMAGES_REFUSED);
    const batch = this.takeBatch(true);
    this.publishQueue();
    const failed = await this.steerQueued(batch, new Set());
    return failed === null ? { ok: true, sent: batch.length } : refused(`Could not add them to the running turn: ${failed}`);
  }

  /**
   * Hand queued messages (already out of the queue, marked sent) to the adapter's `steer` as one message. Nothing else
   * is sent while it is on its way (`steering`). Taken: one `user` row. Refused: back where they were (after the ones
   * that were before them, `before`; any queued meanwhile stay behind them), not shown, unmarked. Either way the queue
   * then drains, since the turn may have ended meanwhile. Returns why it was refused, or null.
   */
  private async steerQueued(items: Queued[], before: ReadonlySet<string>): Promise<string | null> {
    const message = joinBatch(items);
    let failed: string | null = null;
    this.steering += 1;
    try {
      await (message.images ? this.adapter.steer!(message.text, message.images) : this.adapter.steer!(message.text));
    } catch (err) {
      failed = errorText(err);
    } finally {
      this.steering -= 1;
    }
    if (this.ending) return failed;
    if (failed === null) {
      // Shown as sent only once the harness took it: a refused message stays queued and is shown when it is sent.
      this.publish(userEvent(message));
    } else {
      for (const q of items) this.leftQueue.delete(q.id);
      this.queue.splice(this.queue.filter((q) => before.has(q.id)).length, 0, ...items);
      this.publishQueue();
    }
    this.drain();
    return failed;
  }

  private forget(id: string, outcome: 'sent' | 'cancelled'): void {
    this.leftQueue.set(id, outcome);
    if (this.leftQueue.size > LEFT_QUEUE_MEMORY) this.leftQueue.delete(this.leftQueue.keys().next().value!);
  }

  /** Publish the queue when its membership changed since the last time. */
  private publishQueue(): void {
    const ids = this.queue.map((q) => q.id).join(' ');
    if (ids === this.publishedQueue) return;
    this.publishedQueue = ids;
    this.publish({
      type: 'queue',
      items: this.queue.map((q) => ({ id: q.id, text: clipAgentText(q.text), ...(q.images ? { images: q.images.length } : {}) })),
    });
  }

  /** The harness takes images with the model in use now (asked each time: Pi's answer follows its model). */
  private takesImages(): boolean {
    return this.adapter.capabilities().images === true;
  }

  private updateState(): void {
    if (this.ending || !this.ready) return;
    const waiting = [...this.pending.values()].some((p) => p.type === 'approval' || p.blocking);
    const next: AgentRunState = waiting ? 'waiting' : this.turnRunning ? 'running' : 'idle';
    if (next === this.state) return;
    this.state = next;
    this.publish({ type: 'status', state: next });
  }

  /** Returns the event's sequence. */
  private publish(event: AgentEvent): number {
    const entry = this.log.append(event);
    this.out(entry);
    return entry.seq;
  }
}
