/**
 * Pi's records onto the cockpit's events (docs/design/agent-pane-controls.md "Adapter: commands and events"). Pure except
 * for the per-run item bookkeeping it holds: Pi's messages carry no id, so a message's items are named from a per-run
 * counter and the content index, and a tool call's item is Pi's own tool call id.
 *
 * Nothing here logs: a payload never leaves this file except as the fields an event carries.
 */
import { clipAgentText, type AgentEvent, type AgentItem, type AgentItemKind, type AgentItemStatus } from '@shared/agent/types';
import { imageRefsOfContent, type AgentImage } from '@shared/agent/images';

export type PiRecord = Record<string, unknown>;

const obj = (v: unknown): PiRecord | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as PiRecord) : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** `bash` is a command, `edit` and `write` change files, everything else is a tool. */
export function piItemKind(toolName: string): AgentItemKind {
  switch (toolName) {
    case 'bash':
      return 'command';
    case 'edit':
    case 'write':
      return 'file-change';
    default:
      return 'tool';
  }
}

/**
 * Pi's model object holds the endpoint URL and can hold request headers. Only these four fields ever leave the
 * adapter; anything else of a model object is dropped here.
 */
export function projectModel(v: unknown): { id: string; provider?: string; name?: string; contextWindow?: number } | null {
  const m = obj(v);
  const id = str(m?.['id']);
  if (!m || !id) return null;
  const provider = str(m['provider']);
  const name = str(m['name']);
  const window = m['contextWindow'];
  return {
    id,
    ...(provider ? { provider } : {}),
    ...(name ? { name } : {}),
    ...(typeof window === 'number' && Number.isFinite(window) ? { contextWindow: window } : {}),
  };
}

/**
 * Whether a model object takes images: its `input` lists `image` (pi-ai `Model.input`). Nothing else of the object is
 * read; a model that does not say takes none.
 */
export function piTakesImages(v: unknown): boolean {
  const input = obj(v)?.['input'];
  return Array.isArray(input) && input.includes('image');
}

/** Pi's `ImageContent` for `prompt` and `steer`: the bytes as base64 with their type. */
export const piImages = (images: readonly AgentImage[]): Array<{ type: 'image'; data: string; mimeType: string }> =>
  images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }));

/** A user message as the transcript shows it: its text and a placeholder per image (never the data); null when empty. */
export function piUserEvent(message: PiRecord): Extract<AgentEvent, { type: 'user' }> | null {
  const text = contentText(message['content']).trim();
  const images = imageRefsOfContent(message['content']);
  if (!text && images.length === 0) return null;
  return { type: 'user', text: clipAgentText(text), ...(images.length ? { images } : {}) };
}

/** Pi's thinking levels in Pi's own order (pi-ai `EXTENDED_THINKING_LEVELS`). */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * The thinking levels Pi offers for a model object, as pi-ai's `getSupportedThinkingLevels` computes them (Pi 1.10):
 * `off` alone for a model without reasoning; otherwise every level except one the model's `thinkingLevelMap` maps to
 * null, with `xhigh` and `max` only where the map names them. Reads `reasoning` and which levels the map names, never
 * what they map to. Null for something that is not a model.
 */
export function piThinkingLevels(v: unknown): string[] | null {
  const m = obj(v);
  if (!m || !str(m['id'])) return null;
  if (!m['reasoning']) return ['off'];
  const map = obj(m['thinkingLevelMap']);
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map ? map[level] : undefined;
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

/** The text of a content value: a string, or the text blocks of a block list. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => obj(b))
    .filter((b): b is PiRecord => b?.['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => b['text'] as string)
    .join('\n');
}

/** The names a system message's `toolsAdded` declares (Tool objects, or names). */
export function toolNames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((t) => (typeof t === 'string' ? t : str(obj(t)?.['name']))).filter((n): n is string => typeof n === 'string');
}

/** A count Pi reported: a finite number, not negative. */
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * `get_session_stats` as the usage meter reads it (Pi 1.10: `tokens.{input, output, cacheRead, cacheWrite}`, `cost` in
 * US dollars, `contextUsage.{tokens, contextWindow}`; probed). Input counts the cache writes, as Claude's does; the
 * cache reads are the cached input. `contextUsage` is absent without a model or a context window, and its `tokens` is
 * null right after a compaction until the next reply: the context part is then left out (the fold keeps the last
 * figure). Only these numbers leave the adapter; the session file path and id in the answer are dropped here. Null for
 * an answer without token counts.
 */
export function piUsage(v: unknown): Extract<AgentEvent, { type: 'usage' }> | null {
  const d = obj(v);
  const tokens = obj(d?.['tokens']);
  if (!d || !tokens) return null;
  const context = obj(d['contextUsage']);
  const used = count(context?.['tokens']);
  const window = count(context?.['contextWindow']);
  const cost = count(d['cost']);
  return {
    type: 'usage',
    input: (count(tokens['input']) ?? 0) + (count(tokens['cacheWrite']) ?? 0),
    output: count(tokens['output']) ?? 0,
    cachedInput: count(tokens['cacheRead']) ?? 0,
    ...(used !== undefined ? { contextUsed: used } : {}),
    ...(window ? { contextWindow: window } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

/** How many raw characters `plainText` reads per visible character it keeps. */
const PLAIN_TEXT_ROOM = 8;

/**
 * An extension's text as plain text for the pane: terminal escapes (CSI, OSC and other ESC sequences; extensions
 * colour their TUI status) removed, every other control or format character (bidi, zero-width) removed, white space
 * run together, at most `max` characters. Empty when nothing printable is left.
 */
export function plainText(v: string, max: number): string {
  // Only a bounded prefix is cleaned (room for escapes around `max` visible characters), so a huge string costs no
  // more than a short one. A cut that splits a surrogate pair drops its lone half; a cut text ends with "…".
  const room = max * PLAIN_TEXT_ROOM;
  const cut = v.length > room;
  const source = cut ? v.slice(0, room).replace(/[\uD800-\uDBFF]$/, '') : v;
  /* eslint-disable no-control-regex -- the escapes and control characters are exactly what is removed */
  const text = source
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u001b[@-_]?/g, '')
    .replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  /* eslint-enable no-control-regex */
  const chars = Array.from(text);
  if (chars.length > max) return `${chars.slice(0, max - 1).join('')}…`;
  return cut && text ? `${text}…` : text;
}

/** What a tool call's arguments show: the command of `bash`, the path of a file tool, else the arguments. */
function toolInput(toolName: string, args: unknown): { input?: string; paths?: string[] } {
  const a = obj(args);
  if (!a) return {};
  if (toolName === 'bash' && typeof a['command'] === 'string') return { input: clipAgentText(a['command']) };
  const path = str(a['path']) ?? str(a['file_path']);
  if (path) return { input: clipAgentText(path), paths: [path] };
  const text = JSON.stringify(a, null, 2);
  return text && text !== '{}' ? { input: clipAgentText(text) } : {};
}

interface ToolState {
  item: AgentItem;
}

/** One message's content blocks as items, by content index. */
type BlockKinds = Map<number, 'text' | 'thinking' | 'toolCall'>;

export class PiMapper {
  /** The run counter: every assistant message gets the next number. */
  private messageN = 0;
  private current: { prefix: string; blocks: BlockKinds; toolIds: Map<number, string> } | null = null;
  private readonly tools = new Map<string, ToolState>();

  constructor(private readonly prefix: string) {}

  private blockId(index: number): string {
    return `${this.current!.prefix}.${index}`;
  }

  /** A message started. Only an assistant message opens item bookkeeping. */
  messageStart(message: PiRecord): void {
    if (message['role'] !== 'assistant') return;
    this.messageN += 1;
    this.current = { prefix: `${this.prefix}m${this.messageN}`, blocks: new Map(), toolIds: new Map() };
  }

  /** One `assistantMessageEvent`: items appear, deltas follow. */
  messageUpdate(ev: PiRecord): AgentEvent[] {
    if (!this.current) this.messageStart({ role: 'assistant' });
    const type = str(ev['type']) ?? '';
    const index = typeof ev['contentIndex'] === 'number' ? ev['contentIndex'] : -1;
    if (index < 0) return [];
    switch (type) {
      case 'text_start':
      case 'thinking_start': {
        const kind = type === 'text_start' ? 'text' : 'thinking';
        this.current!.blocks.set(index, kind);
        return [{ type: 'item', item: { id: this.blockId(index), kind: kind === 'text' ? 'message' : 'reasoning', title: '', status: 'running' } }];
      }
      case 'text_delta':
      case 'thinking_delta': {
        const delta = str(ev['delta']);
        if (!delta) return [];
        const kind = type === 'text_delta' ? 'text' : 'thinking';
        const out: AgentEvent[] = [];
        if (!this.current!.blocks.has(index)) {
          // A view that attached mid-message: the block's start was before it.
          this.current!.blocks.set(index, kind);
          out.push({ type: 'item', item: { id: this.blockId(index), kind: kind === 'text' ? 'message' : 'reasoning', title: '', status: 'running' } });
        }
        out.push({ type: 'delta', itemId: this.blockId(index), channel: kind === 'text' ? 'text' : 'reasoning', text: delta });
        return out;
      }
      case 'toolcall_start': {
        const id = str(ev['id']);
        const name = str(ev['toolName']) ?? 'tool';
        if (!id) return [];
        this.current!.blocks.set(index, 'toolCall');
        this.current!.toolIds.set(index, id);
        return [this.toolItem(id, name, undefined, 'running')];
      }
      case 'toolcall_end': {
        const call = obj(ev['toolCall']);
        const id = str(call?.['id']) ?? this.current!.toolIds.get(index);
        const name = str(call?.['name']) ?? 'tool';
        if (!id) return [];
        return [this.toolItem(id, name, call?.['arguments'], 'running')];
      }
      default:
        return []; // text_end, thinking_end, toolcall_delta: message_end carries the whole message
    }
  }

  /** An assistant message ended: its items take the authoritative content. */
  messageEnd(message: PiRecord): AgentEvent[] {
    if (message['role'] !== 'assistant') return [];
    if (!this.current) this.messageStart(message);
    const out: AgentEvent[] = [];
    const content = Array.isArray(message['content']) ? message['content'] : [];
    content.forEach((raw, index) => {
      const b = obj(raw);
      if (!b) return;
      if (b['type'] === 'text' || b['type'] === 'thinking') {
        const text = str(b[b['type'] === 'text' ? 'text' : 'thinking']) ?? '';
        if (!text && !this.current!.blocks.has(index)) return;
        out.push({
          type: 'item',
          item: { id: this.blockId(index), kind: b['type'] === 'text' ? 'message' : 'reasoning', title: '', status: 'completed', output: clipAgentText(text) },
        });
      } else if (b['type'] === 'toolCall' && typeof b['id'] === 'string') {
        const name = str(b['name']) ?? 'tool';
        // A call whose tool runs next stays running until its execution ends.
        out.push(this.toolItem(b['id'], name, b['arguments'], this.tools.get(b['id'])?.item.status ?? 'running'));
      }
    });
    if (message['stopReason'] === 'error' || message['stopReason'] === 'aborted') {
      const status: AgentItemStatus = message['stopReason'] === 'aborted' ? 'interrupted' : 'failed';
      for (const [, id] of this.current!.toolIds) {
        const t = this.tools.get(id);
        if (t && t.item.status === 'running') {
          t.item = { ...t.item, status };
          out.push({ type: 'item', item: t.item });
        }
      }
    }
    this.current = null;
    return out;
  }

  toolStart(ev: PiRecord): AgentEvent[] {
    const id = str(ev['toolCallId']);
    if (!id) return [];
    return [this.toolItem(id, str(ev['toolName']) ?? 'tool', ev['args'], 'running')];
  }

  /** Pi sends the whole output so far: it replaces what is shown. */
  toolUpdate(ev: PiRecord): AgentEvent[] {
    const id = str(ev['toolCallId']);
    if (!id) return [];
    const output = contentText(obj(ev['partialResult'])?.['content']);
    const t = this.tools.get(id) ?? { item: this.toolItem(id, str(ev['toolName']) ?? 'tool', ev['args'], 'running').item };
    t.item = { ...t.item, output: clipAgentText(output) };
    this.tools.set(id, t);
    return [{ type: 'item', item: t.item }];
  }

  toolEnd(ev: PiRecord): AgentEvent[] {
    const id = str(ev['toolCallId']);
    if (!id) return [];
    const output = contentText(obj(ev['result'])?.['content']);
    const t = this.tools.get(id) ?? { item: this.toolItem(id, str(ev['toolName']) ?? 'tool', ev['args'], 'running').item };
    t.item = { ...t.item, status: ev['isError'] === true ? 'failed' : 'completed', ...(output ? { output: clipAgentText(output) } : {}) };
    this.tools.set(id, t);
    return [{ type: 'item', item: t.item }];
  }

  /** The run settled: anything still running did not finish. */
  settle(aborted: boolean): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const t of this.tools.values()) {
      if (t.item.status === 'running') {
        t.item = { ...t.item, status: aborted ? 'interrupted' : 'completed' };
        out.push({ type: 'item', item: t.item });
      }
    }
    this.tools.clear();
    this.current = null;
    return out;
  }

  private toolItem(id: string, name: string, args: unknown, status: AgentItemStatus): { type: 'item'; item: AgentItem } {
    const prev = this.tools.get(id)?.item;
    const item: AgentItem = {
      ...(prev ?? {}),
      id,
      kind: piItemKind(name),
      title: name,
      status,
      ...toolInput(name, args),
    };
    this.tools.set(id, { item });
    return { type: 'item', item };
  }
}

/** One message of `agent-history pi`: the entry's id, its role, and Pi's message object. */
export interface PiStoredMessage {
  type: string;
  uuid: string;
  message: unknown;
}

/** A key a live message and a stored one share: role and timestamp (Assumption in the proposal). */
export const messageKey = (message: PiRecord): string | null =>
  typeof message['timestamp'] === 'number' && typeof message['role'] === 'string' ? `${message['role']} ${message['timestamp']}` : null;

/**
 * The events that rebuild a stored Pi conversation, oldest first, through the same mapping a live run uses. A tool
 * call with no stored result is shown as interrupted (the process that ran it is gone or moved on).
 */
export function piHistoryEvents(messages: readonly PiStoredMessage[], total: number, totalExact: boolean, prefix: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  const skipped = Math.max(0, total - messages.length);
  if (!totalExact) events.push({ type: 'notice', level: 'info', code: 'history', text: skipped > 0 ? `At least ${skipped} earlier messages are not shown` : 'Earlier messages may not be shown' });
  else if (skipped > 0) events.push({ type: 'notice', level: 'info', code: 'history', text: `${skipped} earlier messages are not shown` });
  const mapper = new PiMapper(prefix);
  for (const stored of messages) {
    const m = obj(stored.message);
    if (!m) continue;
    if (stored.type === 'user') {
      const user = piUserEvent(m);
      if (user) events.push(user);
    } else if (stored.type === 'assistant') {
      mapper.messageStart(m);
      events.push(...mapper.messageEnd(m));
    } else if (stored.type === 'toolResult') {
      events.push(...mapper.toolEnd({ toolCallId: m['toolCallId'], toolName: m['toolName'], result: { content: m['content'] }, isError: m['isError'] }));
    }
  }
  events.push(...mapper.settle(true));
  return events;
}
