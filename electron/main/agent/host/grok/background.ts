/**
 * grok's background work as the pane shows it (docs/proposals/_active_grok-harness.md "Interrupt in the pane"): the
 * shell tasks and subagents grok reported running, one row each, from grok's own frames [P0] and the broker's state
 * line (`background`), which the helper trues up from grok's live lists after every load. A row ends only on grok's
 * report (`_x.ai/task_completed`, `subagent_finished`), or when a state line no longer lists it (it then says grok did
 * not tell how it ended); a stop the user asks for changes nothing until grok reports it.
 *
 * Task ids hold a line break [P0] and every id is grok's: ids reach a row only through `plainLine`, and the row id is
 * this view's own counter, never grok's text.
 */
import { clipAgentText, type AgentEvent, type AgentItem } from '@shared/agent/types';
import { obj, plainLine, str, type AgyRecord } from '../agy/mapper';

/** At most this many rows of each kind (the helper bounds its set at 1024). */
export const BACKGROUND_MAX = 1024;
const ID_MAX = 1024;

interface Row {
  item: AgentItem;
  /** grok's id (task id or subagent id). */
  id: string;
  /** A subagent's child session id. */
  child?: string;
}

const okId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ID_MAX;

export class GrokBackground {
  private readonly tasks = new Map<string, Row>();
  private readonly subagents = new Map<string, Row>();
  /**
   * Every child session id grok ever named to this view (spawned, listed or replayed, running or ended) and the row
   * its frames nest under. A reset keeps it: a child's frames are judged by the un-asked-action rule for as long as
   * grok sends them, also after its subagent finished.
   */
  private readonly known = new Map<string, string>();
  private n = 0;

  constructor(private readonly prefix: string) {}

  /** Whether any task or subagent runs (what Stop all and the restart blocker read). */
  busy(): boolean {
    for (const r of this.tasks.values()) if (r.item.status === 'running') return true;
    for (const r of this.subagents.values()) if (r.item.status === 'running') return true;
    return false;
  }

  /** Every child session id grok named, and its row (see {@link known}). */
  knownChildren(): ReadonlyMap<string, string> {
    return this.known;
  }

  /** The running subagents' child session ids (whose requests the helper keeps waiting while they run). */
  children(): Map<string, string> {
    const out = new Map<string, string>();
    for (const r of this.subagents.values()) if (r.child && r.item.status === 'running') out.set(r.child, r.item.id);
    return out;
  }

  /** grok's subagent id of a running row of this view, or null. */
  subagentOf(itemId: string): string | null {
    for (const r of this.subagents.values()) if (r.item.id === itemId && r.item.status === 'running') return r.id;
    return null;
  }

  /** grok's task id of a running row of this view, or null. */
  taskOf(itemId: string): string | null {
    for (const r of this.tasks.values()) if (r.item.id === itemId && r.item.status === 'running') return r.id;
    return null;
  }

  /** One of grok's notifications; the events it shows (none: not a background frame). */
  notification(method: string, p: AgyRecord): AgentEvent[] {
    const u = obj(p['update']) ?? {};
    const kind = str(u['sessionUpdate']) ?? '';
    switch (method) {
      case '_x.ai/task_backgrounded':
        return this.taskStarted(u);
      case '_x.ai/task_completed':
        return this.taskEnded(obj(u['task_snapshot']) ?? {});
      case '_x.ai/session_notification':
        if (kind === 'task_backgrounded') return this.taskStarted(u);
        if (kind === 'subagent_spawned') return this.subagentStarted(u);
        if (kind === 'subagent_finished') return this.subagentEnded(u);
        return [];
      case '_x.ai/session/update':
        // A load's replay of a spawn (its finish rides along in `_meta`): history, never a running row. It ends as
        // that finish says (a subagent stopped before it finished reads interrupted, not done); none: completed.
        if (kind === 'subagent_spawned') return this.subagentStarted(u, endStatus(str(obj(obj(obj(p['_meta'])?.['x.ai/replaySubagentFinish'])?.['update'])?.['status']) ?? 'completed'));
        return [];
      default:
        return [];
    }
  }

  /**
   * The broker's view of the set (the state line's `background`): every row it does not list stops running, and one
   * it lists that this view has no row for gets one. `null`: a helper that reports none (nothing changes).
   */
  trueUp(state: unknown): AgentEvent[] {
    const s = obj(state);
    if (!s) return [];
    const tasks = new Set((Array.isArray(s['tasks']) ? s['tasks'] : []).filter(okId));
    const subs = new Map<string, string>();
    for (const raw of Array.isArray(s['subagents']) ? s['subagents'] : []) {
      const r = obj(raw);
      if (r && okId(r['subagentId'])) subs.set(r['subagentId'], okId(r['childSessionId']) ? r['childSessionId'] : '');
    }
    const out: AgentEvent[] = [];
    for (const [id, r] of this.tasks) if (r.item.status === 'running' && !tasks.has(id)) out.push(this.endUnknown(r));
    for (const [id, r] of this.subagents) if (r.item.status === 'running' && !subs.has(id)) out.push(this.endUnknown(r));
    for (const id of tasks) {
      const r = this.tasks.get(id);
      if (!r) out.push(...this.taskStarted({ task_id: id }));
      else if (r.item.status !== 'running') out.push(this.runsAgain(r));
    }
    for (const [id, child] of subs) {
      const r = this.subagents.get(id);
      if (!r) out.push(...this.subagentStarted({ subagent_id: id, child_session_id: child }));
      else if (r.item.status !== 'running') {
        // A load's replay showed it as history; grok's live list says it runs.
        if (child && !r.child) r.child = child;
        if (r.child) this.known.set(r.child, r.item.id);
        out.push(this.runsAgain(r));
      }
    }
    return out;
  }

  /** The events of every row still running. */
  running(): AgentEvent[] {
    return [...this.tasks.values(), ...this.subagents.values()]
      .filter((r) => r.item.status === 'running')
      .map((r) => ({ type: 'item', item: r.item }));
  }

  /** grok is gone (its process ended): nothing it ran keeps running (`diesWithBackground` [P0]). */
  ended(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const r of [...this.tasks.values(), ...this.subagents.values()]) {
      if (r.item.status !== 'running') continue;
      r.item = { ...r.item, status: 'interrupted' };
      out.push({ type: 'item', item: r.item });
    }
    return out;
  }

  /**
   * A view reset (a gap, a load): the pane was cleared. Rows that ended are dropped; rows still running are KEPT (a
   * load's replay cannot tell what runs, and Stop all, the restart blocker and a child's judging read them) and their
   * events are returned to be shown again after the reset. The next state line or background frame trues them up.
   */
  reset(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const map of [this.tasks, this.subagents]) {
      for (const [id, r] of [...map]) {
        if (r.item.status === 'running') out.push({ type: 'item', item: r.item });
        else map.delete(id);
      }
    }
    return out;
  }

  private taskStarted(u: AgyRecord): AgentEvent[] {
    const id = u['task_id'];
    if (!okId(id) || this.tasks.has(id) || this.tasks.size >= BACKGROUND_MAX) return [];
    const command = str(u['command']) ?? '';
    const description = str(u['description']) ?? '';
    const item: AgentItem = {
      id: `${this.prefix}bg.task.${(this.n += 1)}`,
      kind: 'command',
      title: plainLine(description || command) || 'background command',
      status: 'running',
      ...(command ? { input: clipAgentText(command) } : {}),
      meta: { background: true },
    };
    this.tasks.set(id, { item, id });
    return [{ type: 'item', item }];
  }

  private taskEnded(snap: AgyRecord): AgentEvent[] {
    const id = snap['task_id'];
    const r = okId(id) ? this.tasks.get(id) : undefined;
    if (!r || r.item.status !== 'running') return [];
    const exit = snap['exit_code'];
    const output = str(snap['output']);
    const failed = typeof exit === 'number' && exit !== 0;
    r.item = {
      ...r.item,
      status: failed ? 'failed' : 'completed',
      ...(output ? { output: clipAgentText(output) } : {}),
      meta: { ...r.item.meta, ...(typeof exit === 'number' && Number.isInteger(exit) ? { exitCode: exit } : {}) },
    };
    return [{ type: 'item', item: r.item }];
  }

  private subagentStarted(u: AgyRecord, status: AgentItem['status'] = 'running'): AgentEvent[] {
    const id = u['subagent_id'];
    if (!okId(id) || this.subagents.has(id) || this.subagents.size >= BACKGROUND_MAX) return [];
    const child = okId(u['child_session_id']) ? u['child_session_id'] : undefined;
    const item: AgentItem = {
      id: `${this.prefix}bg.sub.${(this.n += 1)}`,
      kind: 'subagent',
      title: plainLine(str(u['description']) ?? '') || 'subagent',
      status,
      meta: { background: true },
    };
    this.subagents.set(id, { item, id, ...(child ? { child } : {}) });
    if (child && this.known.size < BACKGROUND_MAX * 4) this.known.set(child, item.id);
    return [{ type: 'item', item }];
  }

  private subagentEnded(u: AgyRecord): AgentEvent[] {
    const id = u['subagent_id'];
    const r = okId(id) ? this.subagents.get(id) : undefined;
    if (!r || r.item.status !== 'running') return [];
    r.item = { ...r.item, status: endStatus(str(u['status']) ?? '') };
    return [{ type: 'item', item: r.item }];
  }

  private runsAgain(r: Row): AgentEvent {
    const { output: _o, ...rest } = r.item;
    r.item = { ...rest, status: 'running' };
    return { type: 'item', item: r.item };
  }

  private endUnknown(r: Row): AgentEvent {
    r.item = { ...r.item, status: 'completed', output: 'grok no longer lists it running (it did not say how it ended)' };
    return { type: 'item', item: r.item };
  }
}

/** How a subagent's end reads: grok's `completed`, `failed`, or stopped (`cancelled`, `killed`); anything else is done. */
function endStatus(s: string): 'completed' | 'failed' | 'interrupted' {
  return s === 'failed' ? 'failed' : s === 'cancelled' || s === 'killed' ? 'interrupted' : 'completed';
}
