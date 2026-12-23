/** Maps a Codex thread item onto the cockpit's item. Pure. */
import { clipAgentText, type AgentGoal, type AgentItem, type AgentItemStatus } from '@shared/agent/types';
import { shellItemInput, shellItemTitle, shellOutputText } from '@shared/agent/shell';
import type { ThreadItem } from './protocol';

export const json = (v: unknown): string => JSON.stringify(v, null, 2) ?? '';

const STATUS: Record<string, AgentItemStatus> = {
  inProgress: 'running',
  completed: 'completed',
  failed: 'failed',
  declined: 'declined',
  interrupted: 'interrupted',
};

/** A collab agent's state (`CollabAgentStatus`) as a subagent item's status; an unknown one is absent. */
export const AGENT_STATUS: Record<string, AgentItemStatus> = {
  pendingInit: 'running',
  running: 'running',
  completed: 'completed',
  errored: 'failed',
  interrupted: 'interrupted',
  shutdown: 'interrupted',
};

/** What a `subAgentActivity` record says its agent is doing (`SubAgentActivityKind`). */
const ACTIVITY_STATUS: Record<string, AgentItemStatus> = {
  started: 'running',
  interacted: 'running',
  interrupted: 'interrupted',
  completed: 'completed',
};

const firstLine = (text: string | null | undefined): string | undefined =>
  text
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean)
    ?.slice(0, 120);

export const changesText = (changes: ReadonlyArray<{ path: string; diff: string; kind?: { type: string } }>): string =>
  changes.map((c) => `${c.kind?.type ?? 'change'} ${c.path}\n${c.diff}`).join('\n');

/**
 * Null for an item that is not shown as a row (the user's own message, plans). `typed`: for the user's own `!command`
 * this view sent, the text it sent (the row shows it).
 */
export function mapItem(item: ThreadItem, done: boolean, parentId?: string, typed?: string): AgentItem | null {
  const base = {
    id: item.id,
    ...(parentId ? { parentId } : {}),
    status: (done ? 'completed' : 'running') as AgentItemStatus,
  };
  const status = (s: string): AgentItemStatus => STATUS[s] ?? base.status;
  const out = (text: string | null | undefined): { output?: string } => (text ? { output: clipAgentText(text) } : {});
  switch (item.type) {
    case 'agentMessage':
      return { ...base, kind: 'message', title: '', ...out(item.text) };
    case 'reasoning':
      return {
        ...base,
        kind: 'reasoning',
        title: '',
        ...out((item.summary?.length ? item.summary : (item.content ?? [])).join('\n\n')),
      };
    case 'commandExecution':
      if (item.source === 'userShell') {
        // The user's own `!command`: titled with the text this view sent, else (history, another view's) the command
        // as codex ran it (`/bin/zsh -lc '…'`). Never `commandActions`: codex's parsed summary drops a `cd` and pipes
        // (probed on 0.178: `cd src && ls` has the action `ls`). Its output plain text (codex passes escapes on).
        const shown = typed ?? item.command;
        return {
          ...base,
          kind: 'command',
          title: shellItemTitle(shown),
          status: status(item.status),
          input: shellItemInput(shown, item.cwd, true),
          ...(item.aggregatedOutput ? { output: shellOutputText(item.aggregatedOutput) } : {}),
          meta: {
            shell: true,
            ...(item.exitCode !== null && item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
            ...(item.durationMs ? { durationMs: item.durationMs } : {}),
          },
        };
      }
      return {
        ...base,
        kind: 'command',
        title: item.command.slice(0, 200),
        status: status(item.status),
        input: clipAgentText(`${item.command}\n(in ${item.cwd})`),
        ...out(item.aggregatedOutput),
        meta: {
          ...(item.exitCode !== null && item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.durationMs ? { durationMs: item.durationMs } : {}),
        },
      };
    case 'fileChange': {
      const paths = item.changes.map((c) => c.path);
      return {
        ...base,
        kind: 'file-change',
        title: `Change ${paths.join(', ')}`.slice(0, 200),
        status: status(item.status),
        paths,
        ...out(changesText(item.changes)),
      };
    }
    case 'mcpToolCall':
      return {
        ...base,
        kind: 'tool',
        title: `${item.server}.${item.tool}`,
        status: status(item.status),
        input: clipAgentText(json(item.arguments)),
        ...out(item.error?.message ?? (item.result ? json(item.result.content) : null)),
      };
    case 'dynamicToolCall':
      return {
        ...base,
        kind: 'tool',
        title: item.tool,
        status: status(item.status),
        input: clipAgentText(json(item.arguments)),
      };
    case 'collabAgentToolCall': {
      const call = {
        ...base,
        title: `Agent: ${item.tool}`,
        status: status(item.status),
        ...(item.prompt ? { input: clipAgentText(item.prompt) } : {}),
        ...(item.model ? { meta: { model: item.model } } : {}),
      };
      // Only a spawn starts a subagent. Waiting for one, messaging or closing it is a step of the caller.
      if (item.tool !== 'spawnAgent') return { ...call, kind: 'tool' };
      return { ...call, kind: 'subagent', title: firstLine(item.prompt) ?? call.title };
    }
    case 'subAgentActivity':
      // One record per change of an agent; the adapter folds the later ones into the first.
      return {
        ...base,
        kind: 'subagent',
        title: `Agent ${item.agentPath}`,
        status: ACTIVITY_STATUS[String(item.kind)] ?? base.status,
        ...(item.model ? { meta: { model: item.model } } : {}),
      };
    case 'webSearch':
      return { ...base, kind: 'web', title: `Web search${item.query ? `: ${item.query}` : ''}` };
    case 'enteredReviewMode':
      // A step of the run: what is reviewed, in codex's words.
      return { ...base, kind: 'tool', title: `Code review: ${firstLine(item.review) ?? 'started'}`.slice(0, 200) };
    case 'exitedReviewMode':
      // Codex follows it with an assistant message of its own (probed on 0.178 for a review that ended without
      // findings), so the review's text is the step's detail, plain text, not a second message.
      return { ...base, kind: 'tool', title: 'Code review finished', ...out(item.review) };
    default:
      return null;
  }
}

/** At most this many files are listed on the turn's diff row. */
export const TURN_DIFF_PATHS = 200;

/**
 * What a turn changed, from codex's aggregated unified diff of the turn (`turn/diff/updated`, the latest one when
 * the turn ended): one completed file-change row with the files and the added and removed line counts, the diff as
 * its (clipped) detail. Display only. Null for an empty diff.
 */
export function turnDiffItem(turnId: string, diff: string): AgentItem | null {
  if (!diff.trim()) return null;
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  // A file's header (`---`, `+++`, mode and index lines) runs from its `diff --git` line to its first hunk.
  let inHeader = false;
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      files.add(header[2]!);
      inHeader = true;
      continue;
    }
    if (line.startsWith('@@')) {
      inHeader = false;
      continue;
    }
    if (inHeader) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  const paths = [...files].slice(0, TURN_DIFF_PATHS);
  // The row itself counts several files ("N files"); one file is named, and a list cut short says so.
  const what =
    files.size === 1 ? `${paths[0]}, ` : files.size > TURN_DIFF_PATHS ? `${files.size} files (first ${TURN_DIFF_PATHS} listed), ` : '';
  return {
    id: `turn-diff:${turnId}`,
    kind: 'file-change',
    title: `Changed in this turn: ${what}+${added} -${removed}`.slice(0, 200),
    status: 'completed',
    ...(paths.length > 0 ? { paths } : {}),
    output: clipAgentText(diff),
    meta: { turnDiff: true, files: files.size, added, removed },
  };
}

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * A Codex `ThreadGoal` (`thread/goal/get`, `set`, `updated`) as the cockpit's goal; null when it is none or not
 * shaped like one. Only the objective, status and the token and time counts are kept.
 */
export function mapGoal(raw: unknown): AgentGoal | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as Record<string, unknown>;
  if (typeof g['objective'] !== 'string' || typeof g['status'] !== 'string') return null;
  const tokenBudget = count(g['tokenBudget']);
  const tokensUsed = count(g['tokensUsed']);
  const timeUsedSeconds = count(g['timeUsedSeconds']);
  return {
    objective: clipAgentText(g['objective']),
    status: g['status'],
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
  };
}
