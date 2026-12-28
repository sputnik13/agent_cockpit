/**
 * Maps Claude Agent SDK messages onto the cockpit's normalized events. No SDK
 * import at runtime, no I/O. Stateful: item ids are `<message.id>:<block
 * ordinal>`, which must match the stream's content-block index (UNVERIFIED
 * against recorded transcripts), and a tool result updates its tool's item.
 *
 * A subagent started in the background (or moved there) stays `running` past the
 * launch notice its tool call returns: it carries `meta.background` and ends when
 * its task reports it. Read from the SDK's types (`run_in_background`,
 * `task_started.is_backgrounded`, `task_updated.patch`, `tool_use_result.status`),
 * UNVERIFIED against a live background run; every order of those signals is handled.
 */
import type { SDKMessage, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { clipAgentText, type AgentCommand, type AgentEvent, type AgentItem } from '@shared/agent/types';
import { CD_COMMAND } from '@shared/agent/changeDirectory';

/**
 * The mode every Claude binary is started in (`--permission-mode=default`, also in the helper's
 * argv builder); the requested mode is applied after start (see the adapter).
 */
export const LAUNCH_PERMISSION_MODE = 'default';

export interface MappedMessage {
  events: AgentEvent[];
  /** The permission mode the session reported (init or status); the adapter checks it. */
  permissionMode?: string;
  /** From the init message: facts for the setup row. */
  init?: Extract<SDKMessage, { type: 'system'; subtype: 'init' }>;
  /** The binary's full command list, unfiltered (`commands_changed`): the adapter reads its settings from it. */
  commands?: SlashCommand[];
  /** The model the session now runs, when the binary switched it itself (a refusal fallback for the session). */
  model?: string;
  /** A `rate_limit_event` arrived: the adapter re-reads the plan windows (the usage area), no notice is raised for it. */
  limitsChanged?: boolean;
  /** False when the message type has no mapping (dropped, counted by type). */
  mapped: boolean;
}

/** Commands that sign out, end the session or enter plan mode: not offered. */
const NEVER_OFFERED = ['exit', 'login', 'logout', 'plan', 'ultraplan'];

/**
 * Claude Code's own commands that set a preference, open a terminal dialog or are
 * internal plumbing. The pane has no dialog for them, so they are not offered:
 * what can be configured is set with native controls (the model picker), not by
 * mixing commands in. Bundled skills such as /code-review or /simplify, plugin,
 * user and project commands are not affected, and neither are action commands
 * like /compact or /context.
 */
const SETTINGS_COMMANDS = new Set([
  'model', 'effort', 'fast', 'advisor', 'autocompact', 'color', 'config', 'output-style', 'focus', 'mcp', 'import',
  'agents', 'auto-mode-setup', 'usage-credits', 'extra-usage', 'heapdump', 'design-consent', 'design-revoke',
  '__remote-workflow', 'workflow-launch-exec',
]);

/**
 * The `/` list of the binary's commands that are not hidden. Its own `/cd` is a terminal dialog: the adapter offers
 * the pane's `/cd` in its place (docs/design/agent-pane-controls.md "Change directory").
 */
export function toAgentCommands(commands: readonly SlashCommand[], terminalOnly: readonly string[] = []): AgentCommand[] {
  const hidden = new Set([...NEVER_OFFERED, ...terminalOnly, CD_COMMAND.name]);
  return commands
    .filter((c) => !hidden.has(c.name) && !SETTINGS_COMMANDS.has(c.name))
    .map((c): AgentCommand => ({
      name: c.name,
      description: c.description ?? '',
      argumentHint: c.argumentHint ?? '',
      source: c.name.includes(':') ? 'plugin' : 'command',
    }));
}

/** A tool input complete and unclipped, or null when it cannot be shown. */
export function formatFullInput(input: unknown): string | null {
  try {
    return JSON.stringify(input, null, 2) ?? null;
  } catch {
    return null;
  }
}

const shownInput = (input: unknown): string => clipAgentText(formatFullInput(input) ?? '[unserializable input]');

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as Array<{ type?: string; text?: unknown }>) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block?.type) parts.push(`[${block.type}]`);
  }
  return parts.join('\n');
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function toolItem(id: string, name: string, input: unknown, parentId?: string): AgentItem {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const path = str(args['file_path']) ?? str(args['notebook_path']);
  const base: AgentItem = {
    id,
    ...(parentId ? { parentId } : {}),
    kind: 'tool',
    title: name,
    status: 'running',
    input: shownInput(input),
    ...(path ? { paths: [path] } : {}),
  };
  if (name === 'Bash') return { ...base, kind: 'command', title: str(args['command'])?.slice(0, 200) ?? name };
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    return { ...base, kind: 'file-change', title: `${name} ${path ?? ''}`.trim() };
  }
  if (name === 'Task' || name === 'Agent') {
    const type = str(args['subagent_type']);
    const prompt = str(args['prompt']);
    const meta = {
      ...(type ? { subagentType: type } : {}),
      // Asked for; the task's own report (`task_started`) and the launch result confirm or correct it.
      ...(args['run_in_background'] === true ? { background: true } : {}),
    };
    return {
      ...base,
      kind: 'subagent',
      title: str(args['description']) ?? name,
      // What the subagent was asked, as text; the description and type are the title and `meta`.
      ...(prompt ? { input: clipAgentText(prompt) } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
    };
  }
  if (name === 'WebSearch' || name === 'WebFetch') return { ...base, kind: 'web' };
  return base;
}

/** A task's reported totals, as the item's `meta` carries them. */
function taskUsage(usage: { total_tokens?: unknown; duration_ms?: unknown } | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof usage?.total_tokens === 'number') out['tokens'] = usage.total_tokens;
  if (typeof usage?.duration_ms === 'number') out['durationMs'] = usage.duration_ms;
  return out;
}

/** "Claude declined to answer on <model> (cyber)": a refusal, with the model and category the binary named. */
function declined(model: unknown, category: unknown): string {
  const on = typeof model === 'string' && model ? ` on ${model}` : '';
  const why = typeof category === 'string' && category ? ` (${category})` : '';
  return `Claude declined to answer${on}${why}`;
}

/** The API's own explanation of a refusal, when it gave one (display only, never parsed). */
function explained(explanation: unknown): string {
  return typeof explanation === 'string' && explanation.trim() ? ` ${explanation.trim()}` : '';
}

const WRITE_ERROR: Record<string, string> = { ENOSPC: 'The disk is full', EDQUOT: 'The disk quota is used up' };

/** What the binary could not save as it exited, and what that means for a resume. */
function writesLost(msg: { error_code?: unknown; lost?: unknown; transcript_session_ids?: unknown; session_id?: unknown }): string {
  const code = typeof msg.error_code === 'string' ? msg.error_code : '';
  const lost = Array.isArray(msg.lost) ? msg.lost : [];
  const ids = Array.isArray(msg.transcript_session_ids) ? msg.transcript_session_ids : [];
  const parts: string[] = [];
  if (lost.includes('transcript')) {
    const earlier = ids.length > 0 && !ids.includes(msg.session_id);
    parts.push(`part of ${earlier ? 'an earlier' : 'this'} session's transcript, so resuming it may miss part of the conversation`);
  }
  if (lost.includes('global_config')) parts.push('changes to its own configuration (~/.claude.json)');
  if (parts.length === 0) parts.push('some of its files');
  return `${WRITE_ERROR[code] ?? `A write failed${code ? ` (${code})` : ''}`}: Claude could not save ${parts.join(' and ')}.`;
}

/**
 * The id a subagent's tool result names it by: a line `agentId: <id>` of the result's text (the launch notice of a
 * background subagent, or the trailer of a result). Only at the start of a line, so an id quoted inside the text does not
 * bind. The text is written for the model and is no documented contract: used only when the structured result
 * (`tool_use_result.agentId`) is absent, as in a stored transcript.
 */
const AGENT_ID_TEXT = /^agentId:\s*([A-Za-z0-9][\w-]*)/m;

/** One entry of the binary's set of live background tasks (`background_tasks_changed`). */
export interface LiveTask {
  task_id: string;
  task_type: string;
  description?: string;
  subagent_type?: string;
  parent_task_id?: string;
  ambient?: boolean;
}

type PlanStatus = 'pending' | 'active' | 'done';
const PLAN_STATUS: Record<string, PlanStatus> = { pending: 'pending', in_progress: 'active', completed: 'done' };

export class ClaudeMapper {
  /** Tool items by tool_use id. */
  private readonly tools = new Map<string, AgentItem>();
  private readonly declined = new Set<string>();
  /** Blocks already seen per assistant message id. */
  private readonly blocks = new Map<string, number>();
  /** The message being streamed, per parent ('' = main thread). */
  private readonly streaming = new Map<string, string>();
  /**
   * Item ids by the SDK's task id: a `task_updated` names only the task. From `task_started`, and from a background
   * subagent's launch result (its `agentId`, which is its task id), so a report naming a tool use this mapper never saw
   * still finds its item.
   */
  private readonly tasks = new Map<string, string>();
  /** Subagents whose task reported its end (`task_notification`). */
  private readonly settled = new Set<string>();
  /**
   * Background subagents replayed from the transcript of a binary that may still run them (a view attaching again):
   * left running until the binary's set of live tasks says which still run (`trueUp`).
   */
  private readonly untrued = new Set<string>();
  /** {@link trueUp} ran: it runs once per mapper. */
  private truedUp = false;
  /**
   * The commands the binary tags as bound to its terminal (`terminal_slash_commands` of the init message). A
   * `commands_changed` list does not carry the tag, so it is applied from here; without it a tagged command
   * reappeared after the first re-list.
   */
  private terminalOnly: readonly string[] = [];

  markDeclined(toolUseId: string): void {
    this.declined.add(toolUseId);
  }

  /**
   * The SDK task id of a subagent item that runs now (what `stopTask` takes), or null: an item that is not a
   * subagent, has ended (its task reported the end, or its item is no longer running), or whose task the binary has
   * not reported yet (`task_started` names it).
   */
  taskOf(itemId: string): string | null {
    const item = this.tools.get(itemId);
    if (!item || item.kind !== 'subagent' || item.status !== 'running' || this.settled.has(itemId)) return null;
    for (const [task, id] of this.tasks) if (id === itemId) return task;
    return null;
  }

  /** Whether a task is one of the subagents shown as running (its own Stop is in the Subagents area). */
  showsRunning(taskId: string): boolean {
    const id = this.tasks.get(taskId);
    return id !== undefined && this.taskOf(id) === taskId;
  }

  /** Forget what only the ended turn needed. Running tools and subagents can still report. */
  endTurn(): void {
    this.blocks.clear();
    this.streaming.clear();
    this.declined.clear();
    for (const [id, item] of this.tools) if (item.status !== 'running' && item.kind !== 'subagent') this.tools.delete(id);
    while (this.tools.size > 500) this.tools.delete(this.tools.keys().next().value!);
    for (const [task, id] of this.tasks) if (!this.tools.has(id)) this.tasks.delete(task);
    for (const id of this.settled) if (!this.tools.has(id)) this.settled.delete(id);
    for (const id of this.untrued) if (!this.tools.has(id)) this.untrued.delete(id);
  }

  /** Entries held, for tests of the pruning. */
  size(): number {
    return this.tools.size + this.blocks.size + this.streaming.size + this.declined.size + this.tasks.size + this.settled.size + this.untrued.size;
  }

  /**
   * The end of a replayed transcript (`historyEvents`): a tool that never got a result there is shown interrupted, and
   * so is a background subagent with no stored end, unless `attached` (the binary that runs it may still run it: it
   * waits for {@link trueUp}). Then what only the replay needed is forgotten, as at the end of a turn.
   */
  endReplay(attached: boolean): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const [id, item] of this.tools) {
      if (item.status !== 'running') continue;
      if (attached && item.kind === 'subagent' && item.meta?.['background'] === true) {
        this.untrued.add(id);
        continue;
      }
      const next: AgentItem = { ...item, status: 'interrupted' };
      this.tools.set(id, next);
      events.push({ type: 'item', item: next });
    }
    this.endTurn();
    return events;
  }

  /**
   * Reconcile the background subagents left running by {@link endReplay} with the binary's live tasks: the set it sends
   * right after a view initializes it again, or `null` when it sent none in time (an older CLI). One whose task is in
   * the set stays running (and can be stopped); one whose task is not, or whose task id is unknown, has ended without a
   * reported end and is shown interrupted. Only a subagent task counts as its task (`local_agent`, not ambient): an id
   * that names a shell or a workflow does not keep a row running. A replayed subagent whose result ended it but whose
   * task still runs (it was moved to the background mid-run) is running again, so it is not shown twice. A live
   * subagent task with no item (launched before the replayed messages) gets one, keyed by its task id. Runs once; later
   * calls change nothing.
   */
  trueUp(live: readonly LiveTask[] | null): AgentEvent[] {
    const events: AgentEvent[] = [];
    if (this.truedUp) return events;
    this.truedUp = true;
    const agents = (live ?? []).filter((t) => t.task_type === 'local_agent' && t.ambient !== true);
    const running = new Set(agents.map((t) => t.task_id));
    for (const id of this.untrued) {
      const item = this.tools.get(id);
      // A row whose task reported its end is no longer running, so it is not here.
      if (!item || item.status !== 'running') continue;
      const task = this.taskOf(id);
      if (task !== null && running.has(task)) continue;
      const next: AgentItem = { ...item, status: 'interrupted' };
      this.tools.set(id, next);
      events.push({ type: 'item', item: next });
    }
    this.untrued.clear();
    for (const t of agents) {
      // A backgrounded main session is no subagent.
      if (t.subagent_type === 'main-session' || !t.task_id) continue;
      const known = this.tasks.get(t.task_id);
      const item = known === undefined ? undefined : this.tools.get(known);
      if (item) {
        if (item.kind !== 'subagent' || item.status !== 'completed' || this.settled.has(item.id)) continue;
        const next: AgentItem = { ...item, status: 'running', output: '', meta: { ...item.meta, background: true } };
        this.tools.set(item.id, next);
        events.push({ type: 'item', item: next });
        continue;
      }
      if (this.tools.has(t.task_id)) continue;
      const parentId = t.parent_task_id ? this.tasks.get(t.parent_task_id) : undefined;
      const added: AgentItem = {
        id: t.task_id,
        ...(parentId ? { parentId } : {}),
        kind: 'subagent',
        title: str(t.description) ?? 'Agent',
        status: 'running',
        meta: { background: true, ...(str(t.subagent_type) ? { subagentType: t.subagent_type } : {}) },
      };
      this.tools.set(added.id, added);
      this.tasks.set(t.task_id, added.id);
      events.push({ type: 'item', item: added });
    }
    return events;
  }

  /**
   * The subagent runs in the background. A result that completed it before its task said so was the
   * launch notice, not its result: it is running again until the task reports its end.
   */
  private toBackground(item: AgentItem): AgentItem {
    if (item.kind !== 'subagent') return item;
    const flagged = item.meta?.['background'] === true ? item : { ...item, meta: { ...item.meta, background: true } };
    if (flagged.status !== 'completed' || this.settled.has(item.id)) return flagged;
    return { ...flagged, status: 'running', output: '' };
  }

  map(msg: SDKMessage): MappedMessage {
    const events: AgentEvent[] = [];
    const done: MappedMessage = { events, mapped: true };
    const none: MappedMessage = { events, mapped: false };
    const parentId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? undefined;
    const parent = parentId ? { parentId } : {};

    switch (msg.type) {
      case 'system':
        return this.system(msg, events);
      case 'stream_event': {
        const ev = msg.event;
        const key = parentId ?? '';
        if (ev.type === 'message_start') this.streaming.set(key, ev.message.id);
        const mid = this.streaming.get(key);
        if (!mid) return done;
        if (ev.type === 'content_block_start' && (ev.content_block.type === 'text' || ev.content_block.type === 'thinking')) {
          const reasoning = ev.content_block.type === 'thinking';
          events.push({
            type: 'item',
            item: {
              id: `${mid}:${ev.index}`,
              ...parent,
              kind: reasoning ? 'reasoning' : 'message',
              title: '',
              status: 'running',
              output: '',
            },
          });
        } else if (ev.type === 'content_block_delta') {
          const id = `${mid}:${ev.index}`;
          if (ev.delta.type === 'text_delta' && ev.delta.text) {
            events.push({ type: 'delta', itemId: id, channel: 'text', text: ev.delta.text });
          } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
            events.push({ type: 'delta', itemId: id, channel: 'reasoning', text: ev.delta.thinking });
          }
        }
        return done;
      }
      case 'assistant': {
        if (msg.error) events.push({ type: 'error', message: `Claude reported an error: ${msg.error}` });
        const mid = msg.message.id;
        for (const block of msg.message.content) {
          const ordinal = this.blocks.get(mid) ?? 0;
          this.blocks.set(mid, ordinal + 1);
          const id = `${mid}:${ordinal}`;
          if (block.type === 'text' || block.type === 'thinking') {
            const reasoning = block.type === 'thinking';
            const text = block.type === 'text' ? block.text : block.thinking;
            events.push({
              type: 'item',
              item: {
                id,
                ...parent,
                kind: reasoning ? 'reasoning' : 'message',
                title: '',
                status: 'completed',
                // Empty (omitted thinking) keeps whatever was streamed.
                ...(text ? { output: clipAgentText(text) } : {}),
              },
            });
          } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
            if (block.name === 'TodoWrite') {
              const todos = (block.input as { todos?: Array<{ content?: unknown; status?: unknown }> })?.todos;
              if (Array.isArray(todos)) {
                events.push({
                  type: 'plan',
                  ...parent,
                  steps: todos.map((t) => ({
                    text: String(t.content ?? ''),
                    status: PLAN_STATUS[String(t.status)] ?? 'pending',
                  })),
                });
                continue;
              }
            }
            const item = toolItem(block.id, block.name, block.input, parentId);
            this.tools.set(block.id, item);
            events.push({ type: 'item', item });
          }
        }
        return done;
      }
      case 'user': {
        const content = msg.message.content;
        if (!Array.isArray(content)) return done;
        // The structured result of the message's one tool result, when the SDK sends it.
        const structured = (msg as { tool_use_result?: unknown }).tool_use_result;
        const single =
          content.filter((b) => b.type === 'tool_result').length === 1 && structured && typeof structured === 'object'
            ? (structured as { status?: unknown; agentId?: unknown })
            : undefined;
        const reported = single?.status;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const item = this.tools.get(block.tool_use_id);
          if (!item) continue;
          const declined = this.declined.has(block.tool_use_id);
          if (item.kind === 'subagent' && !declined && !block.is_error) {
            // The result names the subagent's task (its agentId): a later report of the task, or the binary's set of
            // live tasks, finds the item by it. The newest row wins: an agent resumed under the same id is that row.
            const agent = str(single?.agentId) ?? AGENT_ID_TEXT.exec(textOf(block.content))?.[1];
            if (agent) this.tasks.set(agent, item.id);
          }
          // A subagent started in the background answers its tool call at once with a notice that it was
          // launched. That is not its result: it stays running, and its task reports the end
          // (`task_notification`). Known from the result itself, else from what was asked or reported.
          const launched =
            reported === 'async_launched' || (reported !== 'completed' && item.meta?.['background'] === true);
          if (item.kind === 'subagent' && launched && !declined && !block.is_error) {
            const next = this.toBackground(item);
            if (next !== item) {
              this.tools.set(item.id, next);
              events.push({ type: 'item', item: next });
            }
            continue;
          }
          const status = declined ? 'declined' : block.is_error ? 'failed' : 'completed';
          const next: AgentItem = { ...item, status, output: clipAgentText(textOf(block.content)) };
          this.tools.set(block.tool_use_id, next);
          events.push({ type: 'item', item: next });
        }
        return done;
      }
      case 'tool_progress': {
        const item = this.tools.get(msg.tool_use_id);
        if (item && item.status === 'running') {
          events.push({ type: 'item', item: { ...item, meta: { ...item.meta, seconds: Math.round(msg.elapsed_time_seconds) } } });
        }
        return done;
      }
      case 'result':
        return done; // the adapter ends the turn and reports usage from it
      case 'conversation_reset': {
        this.tools.clear();
        this.blocks.clear();
        this.streaming.clear();
        this.tasks.clear();
        this.settled.clear();
        events.push({ type: 'reset' });
        return done;
      }
      case 'rate_limit_event': {
        // A warning (or a plain "allowed") is the usage area's business: the adapter re-reads the plan windows. Only a
        // refusal is said in the transcript, because it is why the turn cannot go on.
        if (msg.rate_limit_info.status === 'rejected') {
          const type = msg.rate_limit_info.rateLimitType;
          events.push({ type: 'notice', level: 'warn', code: 'rate-limit', text: `Rate limit reached${type ? ` (${type})` : ''}` });
        }
        return { ...done, limitsChanged: true };
      }
      case 'auth_status': {
        if (msg.error) events.push({ type: 'error', message: `Sign-in problem: ${msg.error}` });
        return done;
      }
      default:
        return none;
    }
  }

  private system(msg: Extract<SDKMessage, { type: 'system' }>, events: AgentEvent[]): MappedMessage {
    const done: MappedMessage = { events, mapped: true };
    const notice = (level: 'info' | 'warn', code: string, text: string): void => {
      events.push({ type: 'notice', level, code, text: clipAgentText(text) });
    };
    switch (msg.subtype) {
      case 'init':
        this.terminalOnly = msg.terminal_slash_commands ?? [];
        return { ...done, init: msg, permissionMode: msg.permissionMode };
      case 'status':
        return msg.permissionMode ? { ...done, permissionMode: msg.permissionMode } : done;
      case 'session_state_changed':
        return done; // the host derives run status from turns and pending requests
      case 'commands_changed':
        events.push({ type: 'commands', commands: toAgentCommands(msg.commands, this.terminalOnly) });
        return { ...done, commands: msg.commands };
      case 'model_refusal_fallback': {
        // The turn is retried once on the fallback model; for the session (`scope` absent on older CLIs) the
        // session keeps it. The refused partial stays in the transcript (its retraction is not applied here).
        const local = msg.scope === 'local';
        notice(
          'warn',
          'refusal',
          `${declined(msg.original_model, msg.api_refusal_category)}: the answer was retried on ${msg.fallback_model}` +
            `${local ? ' for a subagent or side question only' : ', which this session uses from now on'}.${explained(msg.api_refusal_explanation)}`,
        );
        return local || !msg.fallback_model ? done : { ...done, model: msg.fallback_model };
      }
      case 'model_refusal_no_fallback':
        notice(
          'warn',
          'refusal',
          `${declined(msg.original_model, msg.api_refusal_category)}, so the turn stopped (no fallback model).${explained(msg.api_refusal_explanation)}`,
        );
        return done;
      case 'session_writes_lost':
        notice('warn', 'writes-lost', writesLost(msg));
        return done;
      case 'local_command_output':
        events.push({
          type: 'item',
          item: { id: msg.uuid, kind: 'message', title: '', status: 'completed', output: clipAgentText(msg.content) },
        });
        return done;
      case 'compact_boundary':
        notice('info', 'compaction', 'Conversation compacted');
        return done;
      case 'api_retry':
        notice('warn', 'retry', `Retrying the request (attempt ${msg.attempt} of ${msg.max_retries})`);
        return done;
      case 'permission_denied':
        this.declined.add(msg.tool_use_id);
        notice('warn', 'permission-denied', `${msg.tool_name} was denied by Claude's own rules or mode`);
        return done;
      case 'informational':
        if (msg.level === 'warning') notice('warn', 'harness', msg.content);
        return done;
      case 'notification':
        notice('info', 'harness', msg.text);
        return done;
      case 'hook_started':
      case 'hook_progress':
        return done;
      case 'hook_response':
        if (msg.outcome === 'error') notice('warn', 'hook', `Hook ${msg.hook_name} failed`);
        return done;
      case 'task_started':
      case 'task_updated':
      case 'task_progress':
      case 'task_notification': {
        // A progress or end report whose tool use this mapper never saw (a view attached after the launch) is found by its task.
        const toolUseId =
          msg.subtype === 'task_updated'
            ? this.tasks.get(msg.task_id)
            : msg.subtype === 'task_started' || (msg.tool_use_id && this.tools.has(msg.tool_use_id))
              ? msg.tool_use_id
              : this.tasks.get(msg.task_id);
        const item = toolUseId ? this.tools.get(toolUseId) : undefined;
        if (!item) return done;
        const subagent = item.kind === 'subagent';
        let next = item;
        if (msg.subtype === 'task_started') {
          this.tasks.set(msg.task_id, item.id);
          if (msg.is_backgrounded === true) next = this.toBackground(item);
          else if (msg.is_backgrounded === false && subagent && item.meta?.['background'] === true) {
            // Asked for the background, started in the foreground: its tool result is its result.
            const { background: _dropped, ...meta } = item.meta;
            next = { ...item, meta };
          }
        } else if (msg.subtype === 'task_updated') {
          if (msg.patch.is_backgrounded === true) next = this.toBackground(item);
        } else if (msg.subtype === 'task_progress') {
          // A frame that trails the task's end changes nothing.
          if (subagent && this.settled.has(item.id)) return done;
          const meta = {
            ...(msg.last_tool_name ? { lastTool: msg.last_tool_name } : {}),
            ...(subagent ? taskUsage(msg.usage) : {}),
          };
          if (Object.keys(meta).length) next = { ...item, meta: { ...item.meta, ...meta } };
        } else {
          const status = msg.status === 'completed' ? 'completed' : msg.status === 'failed' ? 'failed' : 'interrupted';
          next = { ...item, status, output: clipAgentText(msg.summary) };
          if (subagent) {
            this.settled.add(item.id);
            const usage = taskUsage(msg.usage);
            if (Object.keys(usage).length) next = { ...next, meta: { ...item.meta, ...usage } };
          }
        }
        if (next !== item) {
          this.tools.set(item.id, next);
          events.push({ type: 'item', item: next });
        }
        return done;
      }
      default:
        return { events, mapped: false };
    }
  }
}
