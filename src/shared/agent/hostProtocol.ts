/**
 * The session host protocol: JSON frames, one object each. Nothing in a frame
 * depends on the transport carrying it (the Unix socket carries them
 * newline-delimited).
 *
 * `hello`, `welcome`, `approve`, `decline` and `stop` are the version-stable
 * subset: a client and a host of different versions can still use them.
 */
import type { AgentPending, AgentView } from './fold';
import { checkAgentImages, type AgentImage } from './images';
import { checkShellCommand } from './shell';
import { checkCdPath } from './changeDirectory';
import { MENTION_QUERY_LIMIT } from './mention';
import {
  AGENT_TEXT_LIMIT,
  isRewindPoint,
  type AgentLogEntry,
  type AgentReply,
  type AgentRewindPreview,
  type AgentRunState,
  type HarnessId,
  type McpAction,
} from './types';

export const HOST_PROTOCOL = 1;

export interface HelloFrame {
  type: 'hello';
  protocol: number;
  profileHash: string;
  bindingId: string;
  /** The per-start attach key. Never logged. */
  key: string;
  epoch?: string;
  lastSeq?: number;
}

export type CommandFrame = { id: number } & (
  /**
   * `images` only where the session reports `capabilities.images`: an older host's `parseCommand` reads `text` alone
   * and drops the field without a word, so the message would go out without its images.
   */
  | { op: 'send'; text: string; images?: AgentImage[] }
  /** Take back a queued message that has not been sent yet. */
  | { op: 'queue-cancel'; queueId: string }
  /** Add one queued message to the running turn, never interrupting it (with no turn running it goes first). */
  | { op: 'queue-send-now'; queueId: string }
  /**
   * Add the queued messages that can go together (every plain one before the first command, within one message's
   * image limits) to the running turn as one message, texts joined with a line break. Additive: an older host answers
   * `invalid command`.
   */
  | { op: 'queue-send-all-now' }
  | { op: 'interrupt' }
  | { op: 'model'; model: string }
  | { op: 'rename'; name: string }
  /**
   * Compact the conversation now (only while no turn runs; the harness reports it as a turn). `instructions` only
   * where the session reports `capabilities.compactInstructions`.
   */
  | { op: 'compact'; instructions?: string }
  /** Set (`objective`), clear, read or resume the thread's goal; the reply's `note` says what it is now. */
  | { op: 'goal'; action: 'set'; objective: string }
  | { op: 'goal'; action: 'clear' | 'get' | 'resume' }
  /** Read the next older rows of the thread (only where the session reports `capabilities.earlierHistory`). */
  | { op: 'earlier-history' }
  | { op: 'setting'; setting: string; value: string }
  /** `sign-in` only where the session reports `capabilities.mcpSignIn`. */
  | { op: 'mcp'; server: string; action: McpAction }
  /**
   * The files of the session's directory matching `query`, for a `@` mention (only where the session reports
   * `capabilities.fileMentions`); answered in the reply's `files`, to the asking client only.
   */
  | { op: 'files'; query: string }
  /** Stop one running subagent (`itemId`: its subagent item), where the session reports `capabilities.stopSubagent`. */
  | { op: 'subagent-stop'; itemId: string }
  /** Stop one background command (`itemId`: its running row), where the session reports `capabilities.stopBackground`. */
  | { op: 'task-stop'; itemId: string }
  /** Stop all background work and the running turn (`capabilities.stopBackground`). */
  | { op: 'background-stop' }
  /**
   * Withdraw a Send now not read yet (`sendId`: its id in the `send-now` event), where the session reports
   * `capabilities.withdrawSendNow`.
   */
  | { op: 'send-now-withdraw'; sendId: string }
  /**
   * Run the user's own shell command (`capabilities.shell`; only while no turn runs). Main sends it only after the
   * user confirmed it and the directory's consent was checked; `excludeFromContext` only where the session reports it.
   */
  | { op: 'shell'; command: string; excludeFromContext?: boolean }
  /**
   * Move the running harness and its session record to `path`, an absolute directory main resolved on the session's
   * host and checked the consent of (where the session reports `capabilities.changeDirectory` `relocate`; only while
   * nothing runs, waits or is queued). Only main sends it, as the first step of a `/cd`; the restart there follows.
   */
  | { op: 'cd'; path: string }
  /**
   * Rewind to a user message's `point` (where the session reports `capabilities.rewind`; only main sends it, after
   * its own dry run and the user's confirm). `preview` changes nothing and answers what an apply would change;
   * `apply` rewinds only when a fresh dry run still finds `expect` (docs/design/agent-pane-controls.md "Rewind").
   */
  | { op: 'rewind'; point: string; mode: 'preview' }
  | { op: 'rewind'; point: string; mode: 'apply'; expect: AgentRewindPreview }
  | { op: 'approve'; requestId: string; choiceId: string; message?: string }
  | { op: 'answer'; requestId: string; answers: Record<string, string[]> }
  | { op: 'decline'; requestId: string }
  | { op: 'stop' }
);

export type CommandOp = CommandFrame['op'];
export const STABLE_OPS: readonly CommandOp[] = ['approve', 'decline', 'stop'];

export interface WelcomeFrame {
  type: 'welcome';
  protocol: number;
  hostVersion: string;
  epoch: string;
  harness: HarnessId;
  sessionId: string | null;
  root: string;
  status: AgentRunState;
  pending: AgentPending[];
  headSeq: number;
}

export type HostFrame =
  | WelcomeFrame
  | { type: 'refused'; reason: 'profile' | 'key' }
  | { type: 'replay'; events: AgentLogEntry[] }
  | { type: 'snapshot'; snapshot: AgentView }
  | ({ type: 'event' } & AgentLogEntry)
  | ({ type: 'reply'; id: number } & AgentReply);

/** Longest frame a client may send, and the longest before it has authenticated. */
export const CLIENT_FRAME_LIMIT = 2_000_000;
export const HELLO_FRAME_LIMIT = 4_000;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

export function parseHello(v: unknown): HelloFrame | null {
  if (!isObject(v) || v['type'] !== 'hello') return null;
  const { protocol, profileHash, bindingId, key, epoch, lastSeq } = v;
  if (!Number.isInteger(protocol) || !isId(profileHash) || !isId(bindingId) || !isId(key)) return null;
  return {
    type: 'hello',
    protocol: protocol as number,
    profileHash,
    bindingId,
    key,
    ...(isId(epoch) ? { epoch } : {}),
    ...(Number.isInteger(lastSeq) ? { lastSeq: lastSeq as number } : {}),
  };
}

const REWIND_FILE_LIMIT = 100_000;
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** A rewind's expected outcome, rebuilt from only its known fields; null when it is not one. */
export function parseRewindPreview(v: unknown): AgentRewindPreview | null {
  if (!isObject(v) || (v['kind'] !== 'files' && v['kind'] !== 'history')) return null;
  const out: AgentRewindPreview = { kind: v['kind'] };
  const { files } = v;
  if (files !== undefined) {
    if (!Array.isArray(files) || files.length > REWIND_FILE_LIMIT) return null;
    if (!files.every((f) => typeof f === 'string' && f.length > 0 && f.length <= 4096)) return null;
    out.files = files as string[];
  }
  for (const key of ['insertions', 'deletions', 'turns', 'skippedLinks'] as const) {
    if (v[key] === undefined) continue;
    if (!isCount(v[key])) return null;
    out[key] = v[key];
  }
  return out;
}

/** A client's command, rebuilt from only the fields its `op` has; null when it is not one. */
export function parseCommand(v: unknown): CommandFrame | null {
  if (!isObject(v) || !Number.isInteger(v['id'])) return null;
  const id = v['id'] as number;
  const { op, text, requestId, choiceId, message, answers } = v;
  switch (op) {
    case 'send': {
      if (typeof text !== 'string' || text.length === 0) return null;
      if (v['images'] === undefined) return { id, op, text };
      const checked = checkAgentImages(v['images']);
      if (!('images' in checked)) return null;
      return checked.images.length > 0 ? { id, op, text, images: checked.images } : { id, op, text };
    }
    case 'queue-cancel':
    case 'queue-send-now':
      return isId(v['queueId']) ? { id, op, queueId: v['queueId'] as string } : null;
    case 'queue-send-all-now':
      return { id, op };
    case 'setting':
      return isId(v['setting']) && isId(v['value']) ? { id, op, setting: v['setting'] as string, value: v['value'] as string } : null;
    case 'mcp':
      return isId(v['server']) &&
        (v['action'] === 'enable' || v['action'] === 'disable' || v['action'] === 'reconnect' || v['action'] === 'sign-in')
        ? { id, op, server: v['server'] as string, action: v['action'] }
        : null;
    case 'files':
      return typeof v['query'] === 'string' && v['query'].length <= MENTION_QUERY_LIMIT ? { id, op, query: v['query'] as string } : null;
    case 'rename':
      return typeof v['name'] === 'string' && v['name'].trim().length > 0 && v['name'].length <= 200
        ? { id, op, name: (v['name'] as string).trim() }
        : null;
    case 'model':
      return isId(v['model']) ? { id, op, model: v['model'] as string } : null;
    case 'subagent-stop':
      return isId(v['itemId']) ? { id, op, itemId: v['itemId'] as string } : null;
    case 'task-stop':
      return isId(v['itemId']) ? { id, op, itemId: v['itemId'] as string } : null;
    case 'background-stop':
      return { id, op };
    case 'send-now-withdraw':
      return isId(v['sendId']) ? { id, op, sendId: v['sendId'] as string } : null;
    case 'shell': {
      const checked = checkShellCommand(v['command']);
      const exclude = v['excludeFromContext'];
      if ('refused' in checked || (exclude !== undefined && typeof exclude !== 'boolean')) return null;
      return exclude === true ? { id, op, command: checked.command, excludeFromContext: true } : { id, op, command: checked.command };
    }
    case 'cd': {
      const checked = checkCdPath(v['path']);
      // Only an absolute path: main resolved it; a relative one would resolve against wherever the harness is now.
      // Taken as sent or not at all: a path the check would trim names another directory than the one main checked.
      if ('refused' in checked || checked.path !== v['path'] || !/^(?:\/|[A-Za-z]:[\\/])/.test(checked.path)) return null;
      return { id, op, path: checked.path };
    }
    case 'rewind': {
      const point = v['point'];
      if (!isRewindPoint(point)) return null;
      if (v['mode'] === 'preview') return { id, op, point, mode: 'preview' };
      if (v['mode'] !== 'apply') return null;
      const expect = parseRewindPreview(v['expect']);
      return expect ? { id, op, point, mode: 'apply', expect } : null;
    }
    case 'goal': {
      const action = v['action'];
      if (action === 'clear' || action === 'get' || action === 'resume') return { id, op, action };
      const objective = typeof v['objective'] === 'string' ? v['objective'].trim() : '';
      return action === 'set' && objective.length > 0 && objective.length <= AGENT_TEXT_LIMIT ? { id, op, action, objective } : null;
    }
    case 'compact': {
      const instructions = v['instructions'];
      if (instructions === undefined) return { id, op };
      if (typeof instructions !== 'string') return null;
      const trimmed = instructions.trim();
      if (trimmed.length > AGENT_TEXT_LIMIT) return null;
      return trimmed ? { id, op, instructions: trimmed } : { id, op };
    }
    case 'interrupt':
    case 'earlier-history':
    case 'stop':
      return { id, op };
    case 'approve':
      if (!isId(requestId) || !isId(choiceId)) return null;
      if (message !== undefined && typeof message !== 'string') return null;
      return { id, op, requestId, choiceId, ...(message ? { message } : {}) };
    case 'decline':
      return isId(requestId) ? { id, op, requestId } : null;
    case 'answer': {
      if (!isId(requestId) || !isObject(answers)) return null;
      const entries = Object.entries(answers);
      if (!entries.every(([, a]) => Array.isArray(a) && a.every((x) => typeof x === 'string'))) return null;
      return { id, op, requestId, answers: Object.fromEntries(entries) as Record<string, string[]> };
    }
    default:
      return null;
  }
}
