/**
 * Prior Claude sessions: the list a person can resume and the events that put an
 * earlier conversation back in the transcript. The SDK reads the session files;
 * the one write is a rename, the title line the SDK itself appends.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { clipAgentText, isRewindPoint, type AgentEvent, type AgentSessionInfo } from '@shared/agent/types';
import { imageRefsOfContent } from '@shared/agent/images';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { ClaudeMapper } from './mapper';

/** Sessions read for one list, archived and not, before the asked kind is kept. */
const LIST_SCAN = 200;

/** Messages replayed from the end of a session; older ones are left out with a notice. */
export const HISTORY_LIMIT = 200;

/** The SDK's own record of a session message (`getSessionMessages`). */
export interface StoredMessage {
  type: 'user' | 'assistant' | 'system';
  uuid: string;
  message: unknown;
  parent_tool_use_id: string | null;
}

export interface ClaudeSessions {
  /** `archived`: only the sessions the SDK reports archived; otherwise only the others. */
  list(cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]>;
  history(id: string, cwd: string): Promise<StoredMessage[]>;
  /**
   * Give the session this title (what `list` reports as its title). False: the session has no
   * transcript yet to hold it (nothing was written).
   */
  rename(id: string, cwd: string, title: string): Promise<boolean>;
  /**
   * Archive, unarchive or delete a session of this directory. The SDK looks in the transcripts of the directory AND of
   * every git worktree of its repository (probed: the main checkout's `dir` reaches a sibling worktree's session); an
   * unrelated directory finds nothing ("not found in project directory"). So this is no ownership check: the caller
   * refuses a session held anywhere in the profile (sessionActions.ts). Archive is a mark beside the transcript (`<id>/archived.json`), undone by unarchive or by the
   * next prompt; delete removes the transcript and its subagent transcripts. Absent: the source cannot.
   */
  action?(id: string, cwd: string, action: AgentSessionAction): Promise<void>;
}

export const sdkSessions: ClaudeSessions = {
  async list(cwd, opts) {
    const { listSessions } = await import('@anthropic-ai/claude-agent-sdk');
    // The SDK lists archived sessions too (`archived: true`); more are read so that 50 of the asked kind remain.
    const rows = await listSessions({ dir: cwd, limit: LIST_SCAN });
    const archived = opts?.archived === true;
    return rows
      .filter((r) => (r.archived === true) === archived)
      .map((r) => ({
        id: r.sessionId,
        title: r.customTitle || r.summary || r.firstPrompt || '',
        updatedAt: r.lastModified,
        ...(r.gitBranch ? { branch: r.gitBranch } : {}),
        ...(r.archived === true ? { archived: true } : {}),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 50);
  },
  async action(id, cwd, action) {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    switch (action) {
      case 'archive':
        return sdk.archiveSession(id, { dir: cwd });
      case 'unarchive':
        return sdk.unarchiveSession(id, { dir: cwd });
      case 'delete':
        return sdk.deleteSession(id, { dir: cwd });
    }
  },
  async history(id, cwd) {
    const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
    return getSessionMessages(id, { dir: cwd });
  },
  async rename(id, cwd, title) {
    const { renameSession } = await import('@anthropic-ai/claude-agent-sdk');
    try {
      await renameSession(id, title, { dir: cwd });
      return true;
    } catch (err) {
      // The SDK appends only to an existing, non-empty transcript and reports a missing one as
      // "Session <id> not found …": a session before its first saved turn.
      if (err instanceof Error && /^Session \S+ not found\b/.test(err.message)) return false;
      throw err;
    }
  },
};

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => (b as { type?: string })?.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

const INJECTED = /^<(local-command|system-reminder|task-notification|command-)/;

/** Text the person typed, or null for tool results and machine-injected turns. */
function promptText(message: unknown): string | null {
  const text = messageText(message);
  if (!text || INJECTED.test(text)) return null;
  return clipAgentText(text);
}

/**
 * What a stored prompt shows: its text and a placeholder for each image it carried (the type only; the stored base64
 * is never read, and the helper clips it anyway). Null for a tool result or a machine-injected turn.
 */
function promptEvent(message: unknown): Extract<AgentEvent, { type: 'user' }> | null {
  if (INJECTED.test(messageText(message))) return null;
  const text = promptText(message);
  const images = imageRefsOfContent((message as { content?: unknown } | null)?.content);
  if (!text && images.length === 0) return null;
  return { type: 'user', text: text ?? '', ...(images.length ? { images } : {}) };
}

const tagged = (text: string, name: string): string | undefined =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() || undefined;

/**
 * The end of a background task as the conversation stores it: the notice Claude Code injects as a
 * user turn (`<task-notification>` with `<tool-use-id>`, `<status>`, `<summary>` and, for a subagent,
 * `<result>`). Returned as the live `task_notification` the mapper already understands, or null.
 * The text format is the harness's own and is not a documented contract: a notice that does not
 * parse leaves its subagent without a reported end, which the replay shows as interrupted.
 */
function taskNotice(message: unknown): SDKMessage | null {
  const text = messageText(message);
  if (!text.startsWith('<task-notification>')) return null;
  const toolUseId = tagged(text, 'tool-use-id');
  const status = tagged(text, 'status');
  if (!toolUseId || !status) return null;
  return {
    type: 'system',
    subtype: 'task_notification',
    task_id: tagged(text, 'task-id') ?? '',
    tool_use_id: toolUseId,
    status,
    output_file: '',
    summary: tagged(text, 'result') ?? tagged(text, 'summary') ?? '',
  } as unknown as SDKMessage;
}

/**
 * The events that rebuild the conversation in a stored session: the last
 * {@link HISTORY_LIMIT} messages through the same mapper a live turn uses. A tool
 * that never got a result is shown as interrupted, not running; so is a background
 * subagent with no stored notice of its end (a new binary does not run it).
 *
 * `live`: the view attaches again to the binary that still runs the session, and its
 * replay goes through that view's own mapper. A background subagent with no stored end
 * is then left running: the binary may still run it, and the adapter trues it up with
 * the binary's set of live tasks (`ClaudeMapper.trueUp`).
 */
export function historyEvents(
  messages: readonly StoredMessage[],
  omitted = 0,
  omittedIsLowerBound = false,
  live?: { mapper: ClaudeMapper },
): AgentEvent[] {
  const events: AgentEvent[] = [];
  const mapper = live?.mapper ?? new ClaudeMapper();
  // `omitted` is what a reader that bounds its answer left out before the first message given;
  // a reader that stopped counting gives a lower bound.
  const skipped = Math.max(0, messages.length - HISTORY_LIMIT) + omitted;
  if (omittedIsLowerBound) {
    const text = skipped > 0 ? `At least ${skipped} earlier messages are not shown` : 'Earlier messages may not be shown';
    events.push({ type: 'notice', level: 'info', code: 'history', text });
  } else if (skipped > 0) {
    events.push({ type: 'notice', level: 'info', code: 'history', text: `${skipped} earlier messages are not shown` });
  }
  for (const m of messages.slice(-HISTORY_LIMIT)) {
    if (m.type === 'user' && !m.parent_tool_use_id) {
      const prompt = promptEvent(m.message);
      // The stored uuid is the message's file checkpoint key (docs/design/agent-pane-controls.md "Rewind").
      if (prompt) events.push(isRewindPoint(m.uuid) ? { ...prompt, point: m.uuid } : prompt);
    }
    if (m.type !== 'user' && m.type !== 'assistant') continue;
    const notice = m.type === 'user' && !m.parent_tool_use_id ? taskNotice(m.message) : null;
    const mapped = mapper.map(
      notice ?? ({ type: m.type, message: m.message, parent_tool_use_id: m.parent_tool_use_id } as unknown as SDKMessage),
    );
    for (const e of mapped.events) if (e.type === 'item' || e.type === 'plan') events.push(e);
  }
  events.push(...mapper.endReplay(live !== undefined));
  return events;
}
