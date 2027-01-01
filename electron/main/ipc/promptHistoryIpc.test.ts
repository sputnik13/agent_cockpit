/**
 * The `prompt-history:*` channels (./promptHistoryIpc.ts) over a real store: every call names its project and is
 * refused without one, an unknown project is refused, "Remember sent messages" off writes nothing (the messages are
 * held in this process only), the orphan prune runs once before the first list, and no refusal carries the message.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { Channels } from '@shared/ipc/channels';
import { migrations } from '../store/migrations';
import { runMigrations } from '../store/sqlite';
import { addProjectOn } from '../store/projects';
import { addPromptOn, listPromptsOn } from '../store/promptHistory';
import { PromptHistoryService, registerPromptHistoryIpc } from './promptHistoryIpc';

type DB = Database.Database;
type Handler = (event: unknown, req?: unknown) => unknown;

let db: DB;
let handlers: Map<string, Handler>;
let projectId: string;

const call = (channel: string, req?: unknown): unknown => {
  const h = handlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return h({}, req);
};

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  projectId = addProjectOn(db, { label: 'api', connection: { kind: 'local', rootPath: '/work/api' } }).id;
  handlers = new Map();
  const service = new PromptHistoryService({ db: () => db, isProject: (id) => id === projectId });
  registerPromptHistoryIpc({ handle: (channel, listener) => void handlers.set(channel, listener) }, service);
});
afterEach(() => db.close());

describe('prompt-history channels', () => {
  it('serves exactly the five history channels and the two key set channels', () => {
    expect([...handlers.keys()].sort()).toEqual(
      [
        Channels.promptHistoryList,
        Channels.promptHistoryAdd,
        Channels.promptHistoryClear,
        Channels.promptHistoryRemember,
        Channels.promptHistorySetRemember,
        Channels.composerKeySet,
        Channels.composerSetKeySet,
      ].sort(),
    );
  });

  it('records and lists a project’s messages, newest first', () => {
    call(Channels.promptHistoryAdd, { projectId, text: 'first' });
    call(Channels.promptHistoryAdd, { projectId, text: 'second' });
    expect(call(Channels.promptHistoryList, { projectId })).toEqual({ entries: ['second', 'first'] });
  });

  it.each([
    ['nothing', undefined],
    ['no project id', { text: 'hi' }],
    ['an empty project id', { projectId: '', text: 'hi' }],
    ['a project id with a NUL', { projectId: 'p\0q', text: 'hi' }],
  ])('refuses a call that names %s, before anything is read', (_n, req) => {
    for (const channel of [Channels.promptHistoryList, Channels.promptHistoryAdd, Channels.promptHistoryClear]) {
      expect(() => call(channel, req)).toThrow('a project id is required');
    }
  });

  it('refuses a project this profile does not have, without the message in the error', () => {
    let message = '';
    try {
      call(Channels.promptHistoryAdd, { projectId: 'someone-else', text: 'my private words' });
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain('no such project');
    expect(message).not.toContain('my private words');
  });

  it('with remembering off writes nothing to the store, and holds the messages for this run only', () => {
    expect(call(Channels.promptHistorySetRemember, { remember: false })).toEqual({ remember: false });
    call(Channels.promptHistoryAdd, { projectId, text: 'not kept' });
    expect(listPromptsOn(db, projectId)).toEqual([]);
    expect(call(Channels.promptHistoryList, { projectId })).toEqual({ entries: ['not kept'] });
    // A new process (a new service over the same profile) has nothing of it.
    const fresh = new PromptHistoryService({ db: () => db, isProject: () => true });
    expect(fresh.list(projectId)).toEqual([]);
  });

  it('turning remembering off keeps what was stored before; Clear history removes it', () => {
    call(Channels.promptHistoryAdd, { projectId, text: 'kept' });
    call(Channels.promptHistorySetRemember, { remember: false });
    call(Channels.promptHistoryAdd, { projectId, text: 'held' });
    expect(call(Channels.promptHistoryList, { projectId })).toEqual({ entries: ['held', 'kept'] });
    call(Channels.promptHistoryClear, { projectId });
    expect(call(Channels.promptHistoryList, { projectId })).toEqual({ entries: [] });
  });

  it('Clear history for all projects names all: true', () => {
    call(Channels.promptHistoryAdd, { projectId, text: 'one' });
    call(Channels.promptHistoryClear, { all: true });
    expect(listPromptsOn(db, projectId)).toEqual([]);
  });

  it('remember reads the stored flag; set-remember takes a boolean only', () => {
    expect(call(Channels.promptHistoryRemember)).toEqual({ remember: true });
    expect(() => call(Channels.promptHistorySetRemember, { remember: 'no' })).toThrow('remember must be true or false');
    expect(call(Channels.promptHistoryRemember)).toEqual({ remember: true });
  });

  it('the key set is read from and written to the store; only readline or system is accepted', () => {
    expect(call(Channels.composerKeySet)).toEqual({ keySet: 'readline' });
    expect(call(Channels.composerSetKeySet, { keySet: 'system' })).toEqual({ keySet: 'system' });
    expect(call(Channels.composerKeySet)).toEqual({ keySet: 'system' });
    expect(() => call(Channels.composerSetKeySet, { keySet: 'vi' })).toThrow('the key set must be readline or system');
    expect(call(Channels.composerKeySet)).toEqual({ keySet: 'system' });
  });

  it('prunes rows an older build left for a project it removed, once, before the first list', () => {
    addPromptOn(db, 'removed-by-an-older-build', 'left behind');
    call(Channels.promptHistoryList, { projectId });
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_cockpit_prompt_history').get()).toEqual({ n: 0 });
  });
});
