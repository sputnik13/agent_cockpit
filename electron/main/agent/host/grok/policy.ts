/**
 * grok's rules the adapter applies, pure (docs/proposals/_active_grok-harness.md "Permissions, consent and
 * approvals", "Interrupt in the pane"): which tool calls the un-asked-action rule watches, how a tool call is
 * classified, what a typed message may be, which of grok's commands the `/` list offers, and how grok's own refusals
 * read. No state, no I/O; nothing here throws on grok's input.
 */
import type { AgentCommand } from '@shared/agent/types';
import { isGrokRefusedCommandName } from '@shared/agent/grok';
import { commandsOf } from '../agy/controls';
import { obj, str, type AgyRecord } from '../agy/mapper';

/** What `_meta["x.ai/tool"]` says of a tool call [P0]; null: grok gave no classification. */
export interface GrokToolClass {
  name: string;
  kind: string;
  namespace: string;
  readOnly: boolean;
}

/** The `x.ai/tool` classification of a tool call or update, or null (none, or one this build cannot read). */
export function toolClassOf(u: AgyRecord | null | undefined): GrokToolClass | null {
  const x = obj(obj(u?.['_meta'])?.['x.ai/tool']);
  if (!x) return null;
  return {
    name: str(x['name']) ?? '',
    kind: str(x['kind']) ?? '',
    namespace: str(x['namespace']) ?? '',
    // Only an explicit `true` is read-only: a missing or another value is not (fail closed).
    readOnly: x['read_only'] === true,
  };
}

/**
 * Tools grok runs with no request at Ask and that do not themselves act, by their exact grok_build name and kind:
 * `search_tool` finds a tool to call (the call it finds asks for itself), and `spawn_subagent` starts a subagent whose
 * own tool calls ask (they reach the pane as the subagent's requests) [P1 frame logs: both completed at Ask with no
 * `session/request_permission` and `read_only: false`]. Every other tool that is not read-only and ran with no
 * answered request is an un-asked action.
 */
const ASKS_NOTHING: ReadonlyArray<readonly [name: string, kind: string]> = [
  ['search_tool', 'search_tool'],
  ['spawn_subagent', 'task'],
];

/**
 * grok's own read of a background command's or a subagent's output (`get_command_or_subagent_output`), which it runs
 * with no request at Ask, by itself after a background command ends and when a subagent waits for its own command
 * [probed, grok 2.0.31]. It reads what grok already holds (the output it keeps of a task it started, a subagent's
 * result) and starts, stops and writes nothing; it carries no `_meta["x.ai/tool"]`, so it is recognized by its exact
 * shape instead, on EVERY frame of the call: that title (a later frame may leave it out), ACP kind `other` or none, no
 * grok classification, and an input of only task ids and a timeout. Anything else about it is judged as before.
 */
const OWN_READ_TITLE = 'get_command_or_subagent_output';

export function isOwnReadFrame(u: AgyRecord, first: boolean): boolean {
  if (obj(u['_meta'])?.['x.ai/tool'] !== undefined) return false;
  const title = u['title'];
  if (first ? title !== OWN_READ_TITLE : title !== undefined && title !== OWN_READ_TITLE) return false;
  const kind = u['kind'];
  if (kind !== undefined && kind !== 'other') return false;
  const input = u['rawInput'];
  if (input === undefined) return !first;
  const i = obj(input);
  if (!i) return false;
  for (const [k, v] of Object.entries(i)) {
    if (k === 'task_ids') {
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return false;
    } else if (k === 'timeout_ms') {
      if (typeof v !== 'number') return false;
    } else return false;
  }
  return !first || Array.isArray(i['task_ids']);
}

/** grok's kinds of a file change: an edit allowed for the session (`allow-edits-session`) covers them [P1]. */
const EDIT_KINDS: ReadonlySet<string> = new Set(['write', 'edit', 'delete', 'move']);

/**
 * Whether the un-asked-action rule watches a tool call (GT39): it is not read-only (no classification counts as not
 * read-only), it is not one of {@link ASKS_NOTHING}, and it is not a file change after the user allowed edits for the
 * session. `acpKind` is ACP's `kind` of the call, when grok sent one: read only when grok's own `x.ai/tool` gives no
 * kind, so a call grok classifies as a command is never taken for an edit because its ACP kind says so. `ownRead`:
 * every frame of the call had grok's own-read shape ({@link isOwnReadFrame}); it counts only for a call grok gave no
 * classification.
 */
export function watchesTool(c: GrokToolClass | null, acpKind: string, editsAllowed: boolean, ownRead = false): boolean {
  if (!c && ownRead) return false;
  if (c?.readOnly) return false;
  if (c && c.namespace === 'grok_build' && ASKS_NOTHING.some(([n, k]) => n === c.name && k === c.kind)) return false;
  const fileChange = c?.kind ? EDIT_KINDS.has(c.kind) : acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move';
  if (editsAllowed && fileChange) return false;
  return true;
}

/**
 * ACP's tool kind for a call that grok sent without one (its first `tool_call` carries only `_meta["x.ai/tool"]`
 * [P0]), so the row reads as a command or a file change from the start. Unknown: `other`.
 */
export function acpKindOf(c: GrokToolClass | null): string {
  switch (c?.kind) {
    case 'execute':
      return 'execute';
    case 'write':
    case 'edit':
      return 'edit';
    case 'delete':
      return 'delete';
    case 'read':
      return 'read';
    default:
      return 'other';
  }
}

/** grok's `/` list: its commands with every configuration command (`GROK_REFUSED_COMMANDS`) left out (GT42). */
export function grokCommandsOf(list: unknown): AgentCommand[] | null {
  const read = commandsOf(list);
  if (!read) return null;
  // `commandsOf` is agy's reader: its agy hints and its `/goal` refusal are agy's, never grok's.
  return read
    .filter((c) => !isGrokRefusedCommandName(c.name))
    .map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint }));
}

/** grok's held-session refusal of `session/load` (-32600 `held_by_other_process`, `heldBy`) [P1], or null. */
export function heldBy(data: unknown): string | null {
  const d = obj(data);
  if (d?.['code'] !== 'held_by_other_process') return null;
  return str(d['heldBy']) ?? 'another grok process';
}

/** grok's rate-limit refusal (-32003 "Rate limited") [P0]: its own message, or null when it is not one. */
export const GROK_RATE_LIMITED = -32003;
export function rateLimitText(code: number | undefined, data: unknown): string | null {
  if (code !== GROK_RATE_LIMITED) return null;
  return str(obj(data)?.['message']) ?? '';
}

/** A live `user_message_chunk` is never the user's turn: grok's own reminder (shown as a notice) or nothing. */
export function isGrokReminder(text: string): boolean {
  return /^\s*<(system-reminder|system_notification|system-notification)>/i.test(text);
}
