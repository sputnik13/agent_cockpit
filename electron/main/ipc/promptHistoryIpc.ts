/**
 * The `prompt-history:*` channels (docs/design/ui-pane-keybindings.md "History"; persisted data: docs/DESIGN.md
 * "Sent-message history (persisted data)"). Main is the one owner of what is remembered: the store's table, plus, while
 * "Remember sent messages" is off, a list held in this process only (it ends when the app quits).
 *
 * Every call names its project, and a call that names none is refused before anything is read; Clear history for all
 * projects names `all: true`. The text of a message is never logged and never in an error message.
 */
import type Database from 'better-sqlite3';
import { withRecordedPrompt, isRecordablePrompt } from '@shared/promptHistory';
import { Channels } from '@shared/ipc/channels';
import {
  addPromptOn,
  clearAllPromptHistoryOn,
  deletePromptHistoryOfProjectOn,
  listPromptsOn,
  pruneOrphanPromptHistoryOn,
  rememberSentMessagesOn,
  setRememberSentMessagesOn,
  composerKeySetOn,
  setComposerKeySetOn,
  type ComposerKeySetValue,
} from '../store/promptHistory';

type DB = Database.Database;

interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, req: unknown) => unknown): void;
}

export interface PromptHistoryDeps {
  db: () => DB;
  /** Whether `projectId` is a project of this profile (listed or name-only). */
  isProject: (projectId: string) => boolean;
}

/** A refused history call: says which part of the request was wrong, never what the message said. */
export class PromptHistoryRefused extends Error {
  constructor(what: string) {
    super(`prompt history: ${what}`);
    this.name = 'PromptHistoryRefused';
  }
}

function projectIdOf(req: unknown): string {
  const id = (req as { projectId?: unknown } | null | undefined)?.projectId;
  if (typeof id !== 'string' || id.length === 0 || id.includes('\0')) throw new PromptHistoryRefused('a project id is required');
  return id;
}

/** The history service: the store, and the list kept in memory while remembering is off. */
export class PromptHistoryService {
  /** Messages sent while remembering is off, per project, newest first; never written. */
  private readonly session = new Map<string, string[]>();
  private pruned = false;

  constructor(private readonly deps: PromptHistoryDeps) {}

  /** Once per process, before the first read: rows an older build left for a project it removed leave. */
  private prune(db: DB): void {
    if (this.pruned) return;
    this.pruned = true;
    pruneOrphanPromptHistoryOn(db);
  }

  list(projectId: string): string[] {
    const db = this.deps.db();
    this.prune(db);
    const stored = listPromptsOn(db, projectId);
    const held = this.session.get(projectId) ?? [];
    if (held.length === 0) return stored;
    // What was sent this run, while not remembered, is newer than anything stored before it.
    return [...held, ...stored.filter((t) => !held.includes(t))];
  }

  add(projectId: string, text: unknown): void {
    if (!this.deps.isProject(projectId)) throw new PromptHistoryRefused('no such project');
    if (!isRecordablePrompt(text)) return;
    const db = this.deps.db();
    if (rememberSentMessagesOn(db)) {
      addPromptOn(db, projectId, text);
      // A message remembered again is no longer only in memory.
      const held = this.session.get(projectId);
      if (held?.includes(text)) this.session.set(projectId, held.filter((t) => t !== text));
      return;
    }
    this.session.set(projectId, withRecordedPrompt(this.session.get(projectId) ?? [], text));
  }

  clear(target: { projectId: string } | { all: true }): void {
    const db = this.deps.db();
    if ('all' in target) {
      clearAllPromptHistoryOn(db);
      this.session.clear();
      return;
    }
    deletePromptHistoryOfProjectOn(db, target.projectId);
    this.session.delete(target.projectId);
  }

  remember(): boolean {
    return rememberSentMessagesOn(this.deps.db());
  }

  setRemember(remember: boolean): boolean {
    const db = this.deps.db();
    setRememberSentMessagesOn(db, remember);
    return rememberSentMessagesOn(db);
  }

  keySet(): ComposerKeySetValue {
    return composerKeySetOn(this.deps.db());
  }

  setKeySet(keySet: ComposerKeySetValue): ComposerKeySetValue {
    const db = this.deps.db();
    setComposerKeySetOn(db, keySet);
    return composerKeySetOn(db);
  }
}

export function registerPromptHistoryIpc(ipc: IpcMainLike, service: PromptHistoryService): void {
  ipc.handle(Channels.promptHistoryList, (_e, req) => ({ entries: service.list(projectIdOf(req)) }));
  ipc.handle(Channels.promptHistoryAdd, (_e, req) => {
    const projectId = projectIdOf(req);
    service.add(projectId, (req as { text?: unknown }).text);
    return { ok: true as const };
  });
  ipc.handle(Channels.promptHistoryClear, (_e, req) => {
    if ((req as { all?: unknown } | null | undefined)?.all === true) service.clear({ all: true });
    else service.clear({ projectId: projectIdOf(req) });
    return { ok: true as const };
  });
  ipc.handle(Channels.promptHistoryRemember, () => ({ remember: service.remember() }));
  ipc.handle(Channels.promptHistorySetRemember, (_e, req) => {
    const remember = (req as { remember?: unknown } | null | undefined)?.remember;
    if (typeof remember !== 'boolean') throw new PromptHistoryRefused('remember must be true or false');
    return { remember: service.setRemember(remember) };
  });
  // The message box's key set: a profile-wide choice (no project), kept beside the remember flag.
  ipc.handle(Channels.composerKeySet, () => ({ keySet: service.keySet() }));
  ipc.handle(Channels.composerSetKeySet, (_e, req) => {
    const keySet = (req as { keySet?: unknown } | null | undefined)?.keySet;
    if (keySet !== 'readline' && keySet !== 'system') throw new PromptHistoryRefused('the key set must be readline or system');
    return { keySet: service.setKeySet(keySet) };
  });
}
