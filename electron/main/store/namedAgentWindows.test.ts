import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { memoryResumeFacts } from '../agent/resumeFacts';
import { runMigrations } from './sqlite';
import { insertWindowOn, listWindowsOn } from './windows';
import {
  deleteNamedAgentWindowOn,
  heldNamedAgentSessionsOn,
  insertNamedAgentWindowOn,
  listNamedAgentWindowsOn,
  readNamedAgentWindowOn,
  updateNamedAgentFactsOn,
  withNamedAgentWindows,
  type NamedAgentWindow,
} from './namedAgentWindows';

const window: NamedAgentWindow = {
  agentId: 'named-agent-1', projectId: 'project', hostId: 'local',
  binding: { key: 'CONTENT', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa', home: '/profiles/content', identity: 'a:1' },
  facts: { harness: 'codex', cwd: '/project', sessionId: 'thread-1234', tab: true },
};

it('retains named records across reopen while the ordinary windows table only exposes its own records', () => {
  const oldMigrations = migrations.filter(({ version }) => version !== '0023_agent_cockpit_named_agent_windows');
  const before = new Database(':memory:');
  try {
    runMigrations(before, oldMigrations);
    insertWindowOn(before, {
      id: 'unprofiled', projectId: 'project', kind: 'agent', hostId: 'local', directory: '/project', harness: 'codex',
    });
    runMigrations(before);
    insertNamedAgentWindowOn(before, window);
    const reopen = new Database(before.serialize());
    try {
      runMigrations(reopen, oldMigrations);
      expect(listWindowsOn(reopen, { projectId: 'project' }).records.map(({ id }) => id)).toEqual(['unprofiled']);
      runMigrations(reopen);
      expect(listNamedAgentWindowsOn(reopen, 'project')).toEqual([window]);
      expect(listNamedAgentWindowsOn(reopen, 'other')).toEqual([]);
    } finally {
      reopen.close();
    }
  } finally {
    before.close();
  }
});

it('counts remembered holds across projects within one host and physical home', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db);
    insertNamedAgentWindowOn(db, window);
    insertNamedAgentWindowOn(db, { ...window, agentId: 'second-tab', projectId: 'other-project' });
    insertNamedAgentWindowOn(db, { ...window, agentId: 'other-host', hostId: 'remote' });
    insertNamedAgentWindowOn(db, { ...window, agentId: 'other-home', binding: { ...window.binding, identity: 'a:2' } });
    insertNamedAgentWindowOn(db, { ...window, agentId: 'retired-tab', facts: { ...window.facts, closed: true } });
    expect(heldNamedAgentSessionsOn(db, window).map(({ agentId }) => agentId).sort()).toEqual([window.agentId, 'second-tab']);
  } finally {
    db.close();
  }
});

it('preserves the binding through fact edits, rejects stale writes, and deletes only the matching record', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db);
    expect(() => insertNamedAgentWindowOn(db, { ...window, binding: { ...window.binding, key: '../bad' } })).toThrow(/binding/u);
    insertNamedAgentWindowOn(db, window);
    const changed = { ...window.facts, title: 'Saved title' };
    expect(updateNamedAgentFactsOn(db, window, changed)).toBe(true);
    expect(updateNamedAgentFactsOn(db, window, window.facts)).toBe(false);
    const other = { ...window, binding: { ...window.binding, identity: 'a:2' } };
    expect(deleteNamedAgentWindowOn(db, other)).toBe(false);
    expect(readNamedAgentWindowOn(db, window.agentId)).toEqual({ ...window, facts: changed });
    expect(deleteNamedAgentWindowOn(db, window)).toBe(true);
    expect(readNamedAgentWindowOn(db, window.agentId)).toBeNull();
  } finally {
    db.close();
  }
});

it('routes all facts for a named window to the original host without mirroring a tab to older builds', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db);
    insertNamedAgentWindowOn(db, window);
    const old = memoryResumeFacts();
    const changed = vi.fn();
    const local = withNamedAgentWindows(() => db, () => 'local', old, changed);
    const remote = withNamedAgentWindows(() => db, () => 'remote', old, changed);
    local.openTab(window.projectId, window.agentId, { ...window.facts, title: 'New title' }, 'resumed');
    local.record(window.projectId, window.agentId, { ...window.facts, sessionId: 'thread-updated' });
    local.noteTurn(window.projectId, window.agentId);
    expect(changed.mock.calls).toEqual([[window.projectId]]);
    expect(local.entry(window.projectId, window.agentId)).toMatchObject({ title: 'New title', conversed: true, sessionId: 'thread-updated' });
    expect(old.entry(window.projectId, window.agentId)).toBeNull();
    expect(remote.tabs(window.projectId)).toEqual([]);
    expect(() => remote.mark(window.projectId, window.agentId, { tries: 1 })).toThrow('unavailable on this host');
    local.openTab(window.projectId, 'unprofiled', window.facts);
    expect(old.tabs(window.projectId).map(({ agentId }) => agentId)).toEqual(['unprofiled']);
    expect(local.tabs(window.projectId).map(({ agentId }) => agentId)).toEqual(['unprofiled', window.agentId]);
    local.forget(window.projectId, window.agentId);
    local.openTab(window.projectId, window.agentId, window.facts);
    expect(local.isClosed(window.projectId, window.agentId)).toBe(true);
    expect(local.tabs(window.projectId).map(({ agentId }) => agentId)).toEqual(['unprofiled']);
    expect(old.entry(window.projectId, window.agentId)).toBeNull();
    // Even a bad named record reserves its ID. Other windows can still be listed.
    db.prepare('UPDATE agent_cockpit_named_agent_windows SET facts_json = ? WHERE agent_id = ?').run('{}', window.agentId);
    expect(local.tabs(window.projectId).map(({ agentId }) => agentId)).toEqual(['unprofiled']);
    expect(() => local.openTab(window.projectId, window.agentId, window.facts)).toThrow(/named agent window facts/u);
    expect(old.entry(window.projectId, window.agentId)).toBeNull();
  } finally {
    db.close();
  }
});
