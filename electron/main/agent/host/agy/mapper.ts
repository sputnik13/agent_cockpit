/**
 * agy's `session/update` notifications as the pane's events (docs/design/agent-pane-controls.md "Adapter: methods
 * and events", event mapping). Shapes recorded in P0 (agy 1.6.1) [P, P0]:
 *
 * - `agent_message_chunk` / `agent_thought_chunk`: `content: {type: 'text', text}` and a `messageId` (live: one chunk
 *   or many per message; a `session/load` replay: one update per message). A message id repeats across turns
 *   ("step-1"), so an item is keyed by the segment (prompt or load) as well.
 * - `user_message_chunk`: only in a `session/load` replay.
 * - `tool_call` then `tool_call_update`s with `toolCallId`, `kind` (`execute`, `edit`, `other`...), `title`, `status`
 *   (`in_progress`, `pending` while a permission request waits, `completed`, `failed`), `rawInput` (agy's tool input,
 *   e.g. `CommandLine` for `run_command`), `locations: [{path}]`, `content` (`diff` blocks for an edit, `content` text
 *   blocks for output) and `rawOutput` (text, or `{output}`). A command's output arrives only when it ends.
 *
 * Text is clipped with {@link clipAgentText}; nothing is logged.
 */
import { clipAgentText, type AgentEvent, type AgentItem, type AgentItemStatus } from '@shared/agent/types';

export type AgyRecord = Record<string, unknown>;
export const obj = (v: unknown): AgyRecord | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as AgyRecord) : null);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** What the adapter reads of one tool call (merged over its updates). */
export interface AgyTool {
  id: string;
  kind: string;
  title: string;
  name: string;
  status: string;
  rawInput: unknown;
  /** Every path the call names: its `locations`, then a `Path`/`TargetFile` in its input. */
  paths: string[];
  diffs: { path: string; oldText?: string; newText?: string }[];
  output: string;
  exitCode?: number;
}

/** A plain one-line text for a title: control and format characters removed, bounded. */
/**
 * Control and format characters, lone surrogates, and the letters that draw as nothing (Hangul fillers, the braille
 * blank, the Mongolian vowel separator), as `cleanServerText` in `../elicitation.ts` removes them.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0]/gu;
const HIDDEN_BUT_LINES = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0]/gu;

export function plainLine(text: string, max = 200): string {
  const line = text.replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A text the user decides on (an approval's command or detail): every control character but a newline or a tab, every
 * format character (bidi controls, zero-width characters, tags), every lone surrogate and every blank letter, shown as
 * `<U+XXXX>` rather than removed, so what is approved reads as what agy sends; then clipped with {@link clipAgentText}.
 */
export function visibleText(text: string): string {
  const shown = text.replace(HIDDEN_BUT_LINES, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
  return clipAgentText(shown);
}

const json = (v: unknown): string => {
  try {
    return JSON.stringify(v, null, 2) ?? '';
  } catch {
    return '';
  }
};

/** The command line of an `execute` call: agy's `CommandLine` input [P, P0], else its title. */
export function commandLine(t: AgyTool): string {
  const input = obj(t.rawInput);
  return str(input?.['CommandLine']) ?? str(input?.['command']) ?? t.title;
}

/** A diff block as text: the path, then the old and the new content. */
export function diffText(diffs: AgyTool['diffs']): string {
  return diffs
    .map((d) => [`--- ${d.path}`, d.oldText !== undefined ? d.oldText.replace(/^/gm, '- ') : null, d.newText !== undefined ? d.newText.replace(/^/gm, '+ ') : null].filter((x) => x !== null).join('\n'))
    .join('\n\n');
}

function contentOutput(content: unknown): { text: string; diffs: AgyTool['diffs'] } {
  const diffs: AgyTool['diffs'] = [];
  const texts: string[] = [];
  for (const raw of Array.isArray(content) ? content : []) {
    const b = obj(raw);
    if (!b) continue;
    if (b['type'] === 'diff' && typeof b['path'] === 'string') {
      diffs.push({ path: b['path'], ...(typeof b['oldText'] === 'string' ? { oldText: b['oldText'] } : {}), ...(typeof b['newText'] === 'string' ? { newText: b['newText'] } : {}) });
    } else if (b['type'] === 'content') {
      const t = str(obj(b['content'])?.['text']);
      if (t) texts.push(t);
    }
  }
  return { text: texts.join('\n'), diffs };
}

/** Merge one `tool_call` or `tool_call_update` into what is known of the call (ACP updates may name changed fields only). */
export function mergeTool(prev: AgyTool | undefined, u: AgyRecord): AgyTool | null {
  const id = str(u['toolCallId']);
  if (!id) return null;
  const t: AgyTool = prev ? { ...prev } : { id, kind: 'other', title: '', name: '', status: 'in_progress', rawInput: undefined, paths: [], diffs: [], output: '' };
  if (typeof u['kind'] === 'string') t.kind = u['kind'];
  if (typeof u['title'] === 'string') t.title = u['title'];
  if (typeof u['name'] === 'string') t.name = u['name'];
  if (typeof u['status'] === 'string') t.status = u['status'];
  if ('rawInput' in u) t.rawInput = u['rawInput'];
  const paths = new Set<string>();
  for (const l of Array.isArray(u['locations']) ? u['locations'] : []) {
    const p = str(obj(l)?.['path']);
    if (p) paths.add(p);
  }
  const input = obj(t.rawInput);
  for (const key of ['Path', 'TargetFile', 'path']) {
    const p = str(input?.[key]);
    if (p) paths.add(p);
  }
  if (paths.size || !prev) t.paths = [...new Set([...(prev?.paths ?? []), ...paths])];
  if ('content' in u) {
    const c = contentOutput(u['content']);
    if (c.diffs.length) t.diffs = c.diffs;
    if (c.text) t.output = c.text;
  }
  const raw = u['rawOutput'];
  const rawText = str(raw) ?? str(obj(raw)?.['output']);
  if (rawText) t.output = rawText;
  // Not seen in P0's runs (the command output carried no exit code): read when agy names one.
  const exit = obj(raw)?.['exitCode'] ?? obj(raw)?.['exit_code'];
  if (typeof exit === 'number' && Number.isInteger(exit)) t.exitCode = exit;
  for (const d of t.diffs) if (!t.paths.includes(d.path)) t.paths.push(d.path);
  return t;
}

const itemStatus = (status: string): AgentItemStatus => (status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'running');

export class AgyMapper {
  /** A prompt or a load: message ids are per segment. */
  private seg = 0;
  /** The open text item per channel in this segment, by agy's message id (or a run of chunks without one). */
  private readonly text = new Map<string, { item: AgentItem; text: string }>();
  private lastKind = '';
  private run = 0;
  readonly tools = new Map<string, AgyTool>();
  private readonly toolItems = new Map<string, AgentItem>();

  constructor(private readonly prefix: string) {}

  /** A new prompt or load starts: text items of the last one are completed. */
  segment(): AgentEvent[] {
    const out = this.settle();
    this.seg += 1;
    return out;
  }

  /** One update as events; an update this mapper does not show returns none. */
  update(u: AgyRecord): AgentEvent[] {
    const kind = str(u['sessionUpdate']) ?? '';
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        return this.chunk(kind, u);
      case 'user_message_chunk': {
        this.lastKind = kind;
        const text = str(obj(u['content'])?.['text']);
        return text ? [{ type: 'user', text: clipAgentText(text) }] : [];
      }
      case 'tool_call':
      case 'tool_call_update':
        this.lastKind = kind;
        return this.tool(u);
      default:
        return [];
    }
  }

  /** Every running text item is complete; tools still running are interrupted (`interrupted`) or left as they are. */
  settle(interrupted = false): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const { item, text } of this.text.values()) out.push({ type: 'item', item: { ...item, status: 'completed', output: clipAgentText(text) } });
    this.text.clear();
    this.lastKind = '';
    if (interrupted) {
      for (const [id, item] of this.toolItems) {
        if (item.status !== 'running') continue;
        const done: AgentItem = { ...item, status: 'interrupted' };
        this.toolItems.set(id, done);
        out.push({ type: 'item', item: done });
      }
    }
    return out;
  }

  /**
   * The events of every item still running (open text, running tools), unchanged: said again after the view marked
   * them interrupted with a turn they do not belong to (a grok subagent's steps run on after the main turn's Interrupt).
   */
  running(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const { item } of this.text.values()) out.push({ type: 'item', item });
    for (const item of this.toolItems.values()) if (item.status === 'running') out.push({ type: 'item', item });
    return out;
  }

  private chunk(kind: 'agent_message_chunk' | 'agent_thought_chunk', u: AgyRecord): AgentEvent[] {
    const content = obj(u['content']);
    const delta = content?.['type'] === 'text' ? str(content['text']) : undefined;
    if (!delta) return [];
    const channel = kind === 'agent_message_chunk' ? 'text' : 'reasoning';
    const messageId = str(u['messageId']);
    if (this.lastKind !== kind && !messageId) this.run += 1;
    this.lastKind = kind;
    const key = `${channel}:${messageId ?? `run${this.run}`}`;
    const out: AgentEvent[] = [];
    let open = this.text.get(key);
    if (!open) {
      const id = `${this.prefix}${this.seg}.${channel === 'text' ? 'm' : 'r'}.${messageId ? plainLine(messageId, 80) : `run${this.run}`}`;
      open = { item: { id, kind: channel === 'text' ? 'message' : 'reasoning', title: '', status: 'running' }, text: '' };
      this.text.set(key, open);
      out.push({ type: 'item', item: open.item });
    }
    open.text += delta;
    out.push({ type: 'delta', itemId: open.item.id, channel, text: delta });
    return out;
  }

  private tool(u: AgyRecord): AgentEvent[] {
    const t = mergeTool(this.tools.get(str(u['toolCallId']) ?? ''), u);
    if (!t) return [];
    this.tools.set(t.id, t);
    const item = this.toolItem(t);
    this.toolItems.set(t.id, item);
    return [{ type: 'item', item }];
  }

  private toolItem(t: AgyTool): AgentItem {
    const base = { id: `${this.prefix}tool.${plainLine(t.id, 120)}`, status: itemStatus(t.status) };
    if (t.kind === 'execute') {
      const cmd = commandLine(t);
      return {
        ...base,
        kind: 'command',
        title: plainLine(cmd) || 'command',
        input: clipAgentText(cmd),
        ...(t.output ? { output: clipAgentText(t.output) } : {}),
        ...(t.exitCode !== undefined ? { meta: { exitCode: t.exitCode } } : {}),
      };
    }
    if (t.kind === 'edit') {
      const diff = diffText(t.diffs);
      return {
        ...base,
        kind: 'file-change',
        title: plainLine(t.title || `Change ${t.paths.join(', ')}`) || 'file change',
        paths: t.paths.slice(0, 50),
        ...(diff || t.output ? { output: clipAgentText(diff || t.output) } : {}),
      };
    }
    return {
      ...base,
      kind: 'tool',
      title: plainLine(t.name || t.title) || 'tool',
      ...(t.rawInput !== undefined ? { input: clipAgentText(json(t.rawInput)) } : {}),
      ...(t.output ? { output: clipAgentText(t.output) } : {}),
    };
  }
}

/** The transcript row an update of a `session/load` replay belongs to, for the history cap; null: not a row. */
export function replayRow(u: AgyRecord, runOf: () => number): string | null {
  const kind = str(u['sessionUpdate']) ?? '';
  const messageId = str(u['messageId']);
  switch (kind) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return `${kind}:${messageId ?? `run${runOf()}`}`;
    case 'tool_call':
    case 'tool_call_update':
      return `tool:${str(u['toolCallId']) ?? ''}`;
    default:
      return null;
  }
}
