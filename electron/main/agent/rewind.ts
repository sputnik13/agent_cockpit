/**
 * Rewind a session to one of its messages (docs/design/agent-pane-controls.md "Rewind"): Claude restores the files
 * the session edited since it, Codex removes it and every later turn from the thread. Main owns every step: the
 * checks, a dry run, its own native confirm, the checks again, then the apply with what the dry run showed. The
 * renderer names only the pane and the point; nothing else starts a rewind.
 */
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { AgentSnapshot } from '@shared/agent/fold';
import { fileListLine, LISTED_FILES, listedFiles, plainLine } from './host/claude/rewind';
import { HARNESS_LABELS, REWIND_UNANSWERED, type AgentReply, type AgentRewindPreview, type HarnessId } from '@shared/agent/types';

export interface RewindRef {
  projectId: string;
  agentId: string;
}

/** What the confirm shows: one line, then the detail, and the button that rewinds (Cancel is the other). */
export interface RewindConfirm {
  message: string;
  detail: string;
  button: string;
}

export interface RewindDeps {
  snapshot: (ref: RewindRef) => AgentSnapshot | null;
  /** The host op: `preview` (the dry run) or `apply` with what the dry run showed. */
  command: (ref: RewindRef, point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview) => Promise<AgentReply>;
  /** `consentedRoot` for the harness and directory: the resolved path, or throws. */
  authorize: (harness: HarnessId, root: string) => Promise<string>;
  /** Live brokers (any project on the host) and views main holds this run of the session, other than this pane's. */
  otherHolders: (ref: RewindRef, harness: HarnessId, sessionId: string) => Promise<number>;
  /**
   * Every remembered, not closed tab of the profile (any project and host); throws when not known. One tab can be
   * listed more than once (the store and its mirror), so tabs are told apart by agent id, never counted.
   */
  remembered: () => Array<{ harness: string; sessionId: string; agentId?: string }>;
  /** A resume of the session is starting. */
  starting: (harness: HarnessId, sessionId: string) => boolean;
  /**
   * The harness and session id of every harness window of this profile's local cockpit-mux daemon, of any project
   * (agent panes are not listed: the tab memory counts those); rejects when the daemon runs but cannot be read.
   */
  terminals: () => Promise<Array<{ harness: string; sessionId: string }>>;
  /** The confirm's lines about terminal tabs main cannot read (the delete dialog's caveats); never rejects. */
  caveats: () => Promise<string[]>;
  /** The project runs on another host: its paths are checked lexically only (this machine has no such files). */
  remote: boolean;
  confirm: (text: RewindConfirm) => Promise<boolean>;
  /** The real path of a path that exists on this machine, or null (tests replace it). */
  realpathOf?: (path: string) => Promise<string | null>;
}

/**
 * What a sent apply that got no answer reads as (`BrokerAgentManager.rewind`: its reply timed out or the connection
 * closed; the Codex adapter: codex did not answer `thread/revert`): the harness may have done it, so it is never
 * reported as refused.
 */
export { REWIND_UNANSWERED };

export type RewindOutcome = { status: 'done' | 'nothing' | 'cancelled'; note: string };

const NOTHING_REWOUND = 'nothing was rewound';

/** Most files the dialog names; the rest are counted. */
export const DIALOG_FILES = LISTED_FILES;

const plain = plainLine;

interface Target {
  harness: 'claude' | 'codex';
  kind: 'files' | 'history';
  root: string;
  sessionId: string;
  text: string;
  /** User messages from the point's row to the end of what the pane shows. */
  messages: number;
}

/** What main's own view says of the session and the point; throws with why it cannot be rewound now. */
export function rewindTarget(snap: AgentSnapshot | null, point: string): Target {
  if (!snap) throw new Error('agent session not found');
  if (snap.link !== 'attached' || snap.restoring) throw new Error('The session is not attached; nothing was rewound');
  if (snap.state !== 'idle') throw new Error('Rewind only while the session is idle; nothing was rewound');
  if (snap.pending.length > 0 || snap.queue.length > 0) {
    throw new Error('Rewind only with nothing waiting or queued; nothing was rewound');
  }
  const kind = snap.session?.capabilities.rewind;
  const harness = snap.harness;
  if (!kind || !snap.session || (harness !== 'claude' && harness !== 'codex') || kind !== (harness === 'claude' ? 'files' : 'history')) {
    throw new Error('This session cannot rewind');
  }
  const at = snap.entries.findIndex((e) => e.type === 'user' && e.point === point);
  const row = snap.entries[at];
  if (!row || row.type !== 'user') throw new Error('That message is not a rewind point of this session');
  const messages = snap.entries.slice(at).filter((e) => e.type === 'user').length;
  return { harness, kind, root: snap.cwd, sessionId: snap.session.sessionId, text: row.text, messages };
}

/** Throws when another tab (an agent tab or a terminal tab) holds the session, or when that cannot be told. */
async function checkHolders(ref: RewindRef, t: Target, deps: RewindDeps): Promise<void> {
  let others: number;
  let otherTab: boolean;
  let terminalTab: boolean;
  try {
    others = await deps.otherHolders(ref, t.harness, t.sessionId);
    // A remembered tab of the same harness session other than this pane's own; one without an agent id counts.
    otherTab = deps
      .remembered()
      .some((s) => s.harness === t.harness && s.sessionId === t.sessionId && s.agentId !== ref.agentId);
    terminalTab = (await deps.terminals()).some((s) => s.harness === t.harness && s.sessionId === t.sessionId);
  } catch {
    throw new Error(`Could not check whether another tab holds this session; ${NOTHING_REWOUND}`);
  }
  if (terminalTab) throw new Error(`A terminal tab runs this session: close it first; ${NOTHING_REWOUND}`);
  if (others > 0 || otherTab || deps.starting(t.harness, t.sessionId)) {
    throw new Error(`Another tab holds this session; ${NOTHING_REWOUND}`);
  }
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

const defaultRealpath = async (p: string): Promise<string | null> => {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
};

/** Whether anything is at the path itself, a link included (a dangling link exists; its target does not). */
const defaultExists = async (p: string): Promise<boolean> => {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * Every path must be inside the consented root: lexically, and on this machine also through the real path of its
 * deepest existing ancestor (a link out of the root is refused). Something at a path that has no real path (a
 * dangling link, a loop, no permission) is refused too: where a write through it lands cannot be told. Returns the
 * first path that is not inside, or null.
 */
export async function outsideRoot(
  files: readonly string[],
  root: string,
  remote: boolean,
  realpathOf: (p: string) => Promise<string | null> = defaultRealpath,
  existsAt: (p: string) => Promise<boolean> = defaultExists,
): Promise<string | null> {
  const realRoot = remote ? root : ((await realpathOf(root)) ?? root);
  for (const file of files) {
    const abs = resolve(root, file);
    if (!inside(root, abs)) return file;
    if (remote) continue;
    let at = abs;
    let real: string | null = null;
    for (;;) {
      real = await realpathOf(at);
      if (real !== null) break;
      if (await existsAt(at)) return file;
      const up = dirname(at);
      if (up === at) break;
      at = up;
    }
    if (real === null) return file;
    const rest = relative(at, abs);
    if (!inside(realRoot, rest ? resolve(real, rest) : real)) return file;
  }
  return null;
}

/**
 * The confirm's text: what changes, what stays, and that it cannot be undone; then `caveats`, the lines about terminal
 * tabs main cannot read, one paragraph each.
 */
export function rewindConfirm(t: Target, preview: AgentRewindPreview, caveats: readonly string[] = []): RewindConfirm {
  const after = caveats.map((line) => `\n\n${line}`).join('');
  const quoted = `"${plain(t.text, 120) || 'an image'}"`;
  if (t.kind === 'files') {
    const files = preview.files ?? [];
    const lines = preview.insertions !== undefined || preview.deletions !== undefined ? ` (+${preview.insertions ?? 0} −${preview.deletions ?? 0} lines)` : '';
    return {
      message: `Rewind ${files.length} ${files.length === 1 ? 'file' : 'files'} to before ${quoted}?`,
      detail:
        `${HARNESS_LABELS[t.harness]} puts back what the session changed since that message${lines} in ${plain(t.root, 400)}:\n` +
        listedFiles(files, t.root).map((l) => `  ${l}`).join('\n') +
        `\n\nOnly files ${HARNESS_LABELS[t.harness]} changed with its own file tools (such as Edit and Write) are tracked: a ` +
        'file changed only by a shell command (sed -i, git checkout, rm, a code generator) is not listed and stays as it is. ' +
        'Each listed file gets its content from before that message, whatever changed it since, and a file those tools ' +
        'created after it is deleted. Their current content is lost, and the pane cannot undo it. The conversation is not rewound: ' +
        `${HARNESS_LABELS[t.harness]} still remembers what it did. Every session working in this directory sees the change.` +
        after,
      button: 'Rewind files',
    };
  }
  const turns = preview.turns ?? 0;
  return {
    message: `Remove ${quoted} and everything after it from Codex's history?`,
    detail:
      `${turns} ${turns === 1 ? 'turn' : 'turns'} of this thread (${t.messages} of your ${t.messages === 1 ? 'message' : 'messages'} shown here) ` +
      'are removed: Codex no longer remembers them, and a resume shows the shorter thread. No file is changed: edits those turns made stay on disk. This cannot be undone.' +
      after,
    button: 'Remove from history',
  };
}

const replied = (r: AgentReply, harness: HarnessId, kind: 'files' | 'history'): AgentRewindPreview => {
  if (!r.ok) throw new Error(r.error ?? `${HARNESS_LABELS[harness]} did not answer`);
  if (!r.rewind || r.rewind.kind !== kind) throw new Error(`${HARNESS_LABELS[harness]} did not say what a rewind changes`);
  return r.rewind;
};

/** Panes with a rewind open (its checks, dialog or apply): a second one for the same pane is refused. */
const open = new Set<string>();

/**
 * The whole rewind. A rejection is a refusal (nothing was changed), except two that come from the apply: an error
 * the harness raised while rewinding (Claude's says some files may already be rewound; Codex's "Codex did not
 * rewind" is its refusal of `thread/revert`), and an apply that got no answer (`REWIND_UNANSWERED`: the outcome is
 * unknown, the message says so and what to check).
 */
export async function runRewind(ref: RewindRef, point: string, deps: RewindDeps): Promise<RewindOutcome> {
  const pane = `${ref.projectId} ${ref.agentId}`;
  if (open.has(pane)) throw new Error(`A rewind of this session is already open; ${NOTHING_REWOUND}`);
  open.add(pane);
  try {
    return await rewindOnce(ref, point, deps);
  } finally {
    open.delete(pane);
  }
}

async function rewindOnce(ref: RewindRef, point: string, deps: RewindDeps): Promise<RewindOutcome> {
  const before = rewindTarget(deps.snapshot(ref), point);
  const consented = await deps.authorize(before.harness, before.root);
  if (consented !== before.root) throw new Error(`This session's directory now resolves to another path; ${NOTHING_REWOUND}`);
  await checkHolders(ref, before, deps);

  // Dry run first: nothing is shown, asked or changed before the harness says what would change.
  const preview = replied(await deps.command(ref, point, 'preview'), before.harness, before.kind);
  if (before.kind === 'files') {
    if ((preview.files ?? []).length === 0) return { status: 'nothing', note: 'No file changed since this message: nothing to restore' };
    const outside = await outsideRoot(preview.files!, before.root, deps.remote, deps.realpathOf);
    if (outside !== null) {
      throw new Error(`A file to restore is outside the session's directory (${plain(outside, 300)}); ${NOTHING_REWOUND}`);
    }
  } else if (!preview.turns) {
    return { status: 'nothing', note: 'Nothing to remove' };
  }

  if (!(await deps.confirm(rewindConfirm(before, preview, await deps.caveats())))) return { status: 'cancelled', note: 'Rewind cancelled' };

  // Again after the dialog: a turn may have started, a tab may have taken the session, the point may be gone.
  const after = rewindTarget(deps.snapshot(ref), point);
  if (after.sessionId !== before.sessionId || after.harness !== before.harness || after.root !== before.root) {
    throw new Error(`The session changed while you confirmed; ${NOTHING_REWOUND}`);
  }
  if ((await deps.authorize(after.harness, after.root)) !== after.root) {
    throw new Error(`This session's directory now resolves to another path; ${NOTHING_REWOUND}`);
  }
  await checkHolders(ref, after, deps);

  const applied = await deps.command(ref, point, 'apply', preview);
  if (!applied.ok && applied.error === REWIND_UNANSWERED) {
    throw new Error(
      after.kind === 'files'
        ? `${HARNESS_LABELS[after.harness]} did not answer the rewind, which may have run: check the files it listed: ${fileListLine(preview.files ?? [], after.root)}`
        : 'Codex did not answer the rewind, which may have run: the transcript says what the thread held right after, and attaching the tab again reads it again',
    );
  }
  const done = replied(applied, after.harness, after.kind);
  if (done.kind === 'files') {
    const n = done.files?.length ?? 0;
    const files = `${n} ${n === 1 ? 'file' : 'files'}`;
    const left = done.skippedLinks ?? 0;
    return {
      status: 'done',
      note: left > 0 ? `Claude rewound the files but left ${left} of the ${files} as they are: check them` : `Claude rewound the ${files} it listed`,
    };
  }
  const turns = done.turns ?? 0;
  return { status: 'done', note: `Removed ${turns} ${turns === 1 ? 'turn' : 'turns'} from Codex's history` };
}
