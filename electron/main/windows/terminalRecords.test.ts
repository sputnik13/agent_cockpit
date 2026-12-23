/**
 * Mux terminal windows on another host as records (P4.5, plan Q2, risk 5): recorded on the first listing of an
 * attachment, never removed by a listing (empty, partial, failed or after a daemon restart), one record per window
 * whatever its panes do, deleted only by a confirmed close, and only marked closed by a forget while the host cannot
 * destroy the window. Real migrations over an in-memory SQLite database.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from '../store/sqlite';
import { insertWindowOn, listWindowsOn } from '../store/windows';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';
import { TerminalRecorder, terminalWindowRef } from './terminalRecords';
import { terminalWindowsOf } from './windowsCreateIpc';

type DB = Database.Database;

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
const describeDb = dbUsable() ? describe : describe.skip;

const SCOPE = 'p1\0h-other';
const SPEC: ConnectionSpec = { kind: 'remote', user: 'me', host: 'other', port: 22, remotePath: '/work' };

function pane(key: string, kind: 'terminal' | 'agent' = 'terminal') {
  return { sessionId: 's1', paneId: `pane-${key}`, key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind, hostRef: null };
}
function snapshot(windows: Array<{ id: string; panes: ReturnType<typeof pane>[] }>, epoch = 'e1'): MuxTopologySnapshot {
  return {
    epoch,
    revision: 1,
    sessions: [
      {
        sessionId: 's1',
        windowOrder: windows.map((w) => w.id),
        activeWindowId: windows[0]?.id ?? null,
        windows: windows.map((w) => ({ windowId: w.id, panes: w.panes, activePaneId: null, zoomedPaneId: null, layout: null })),
      },
    ],
  };
}

describeDb('TerminalRecorder', () => {
  let db: DB;
  let changed: string[];
  let recorder: TerminalRecorder;
  let specs: Map<string, ConnectionSpec>;
  let connected: Set<string>;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    changed = [];
    specs = new Map([[SCOPE, SPEC]]);
    connected = new Set([SCOPE]);
    recorder = new TerminalRecorder({
      db: () => db,
      specOf: (id) => specs.get(id),
      scopeConnected: (id) => connected.has(id),
      changed: (p) => changed.push(p),
      now: () => new Date('2026-12-22T10:00:00Z'),
    });
  });
  afterEach(() => db.close());

  it('records each terminal window of an attachment once, by its first terminal pane key, with the typed address', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }, { id: 'w2', panes: [pane('k2')] }]));
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    const records = recorder.records('p1');
    expect(records.map((r) => r.backendRef)).toEqual(['k1', 'k2']);
    expect(records[0]).toMatchObject({
      kind: 'terminal',
      hostId: 'h-other',
      conn: { user: 'me', host: 'other', port: 22 },
      directory: '/work',
    });
    expect(changed).toEqual(['p1']); // the second listing added nothing
  });

  it('names the directory a window was created in, else the attachment\'s', () => {
    recorder.created(SCOPE, 'k2', '/work/sub');
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    expect(recorder.records('p1').map((r) => r.directory)).toEqual(['/work', '/work/sub']);
  });

  it('a listing never removes a record: empty, partial, another daemon epoch, or a detached attachment', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    recorder.listed(SCOPE, snapshot([]));
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('other')] }], 'e2'));
    specs.clear();
    recorder.listed(SCOPE, snapshot([]));
    expect(recorder.records('p1').map((r) => r.backendRef)).toEqual(['k1', 'k2', 'other']);
  });

  it('records nothing for a home scope or an agent-only window (and does not even try)', () => {
    const warn = vi.fn();
    recorder = new TerminalRecorder({
      db: () => db,
      specOf: (id) => specs.get(id),
      scopeConnected: () => true,
      changed: (p) => changed.push(p),
      warn,
    });
    specs.set('p1', SPEC);
    recorder.listed('p1', snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    expect(warn).not.toHaveBeenCalled();
    recorder.listed(SCOPE, snapshot([{ id: 'w9', panes: [pane('agent:a1', 'agent')] }]));
    expect(listWindowsOn(db).records).toEqual([]);
    expect(terminalWindowRef({ windowId: 'w', panes: [pane('agent:x', 'agent'), pane('k')], activePaneId: null, zoomedPaneId: null, layout: null })).toBe('k');
  });

  it('a confirmed close deletes only that window\'s record, on the scope\'s own host', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    // The same pane key on another host is another window.
    specs.set('p1\0h-third', SPEC);
    recorder.listed('p1\0h-third', snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    changed.length = 0;
    recorder.closed(SCOPE, ['k1', 'k1b']);
    expect(recorder.records('p1', 'h-other').map((r) => r.backendRef)).toEqual(['k2']);
    expect(recorder.records('p1', 'h-third').map((r) => r.backendRef)).toEqual(['k1']);
    recorder.closed(SCOPE, ['nothing']);
    expect(changed).toEqual(['p1']);
  });

  it('a window is one record whatever its panes do: split, then the original pane closed', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }])); // split
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1b')] }])); // the original pane closed
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1c'), pane('k1b')] }])); // a split in front
    const records = recorder.records('p1');
    expect(records).toHaveLength(1);
    expect(records[0]!.backendRef).toBe('k1b'); // the record follows the window
    // The next run (no pane keys remembered) still finds it by its stored reference.
    const restarted = new TerminalRecorder({
      db: () => db,
      specOf: (id) => specs.get(id),
      scopeConnected: () => true,
      changed: () => undefined,
    });
    restarted.listed(SCOPE, snapshot([{ id: 'w7', panes: [pane('k1b')] }]));
    expect(restarted.records('p1')).toHaveLength(1);
    // Closing the window by any of its current panes deletes it: nothing is orphaned.
    recorder.closed(SCOPE, ['k1c', 'k1b']);
    expect(listWindowsOn(db).records).toEqual([]);
  });

  it('a close by a pane seen in the window deletes its record even when the stored reference is another pane', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }]));
    recorder.closed(SCOPE, ['k1b']);
    expect(recorder.records('p1')).toEqual([]);
  });

  it('forget marks a record closed only while its host cannot destroy the window, and it is never recorded again', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    const [first, second] = recorder.records('p1');
    changed.length = 0;
    // Connected and listed: the host can destroy it, so the tab is closed normally.
    expect(recorder.forget('p1', first!.id)).toBe('host-can-destroy');
    expect(recorder.forget('p1', 'no-such')).toBe('not-found');
    expect(changed).toEqual([]);
    // Connected but no longer listed (gone from the daemon): forgotten.
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    expect(recorder.forget('p1', second!.id)).toBe('closed');
    // Not connected: forgotten.
    connected.clear();
    expect(recorder.forget('p1', first!.id)).toBe('closed');
    expect(changed).toEqual(['p1', 'p1']);
    // Marked, not deleted; no longer a tab.
    const rows = listWindowsOn(db).records;
    expect(rows.map((r) => r.closedAt)).toEqual(['2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z']);
    expect(terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'h-home', root: '/srv' }) }, 'p1')).toEqual([]);
    // A later listing that still shows the windows records nothing again.
    connected.add(SCOPE);
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]));
    expect(listWindowsOn(db).records).toHaveLength(2);
    // A confirmed destroy deletes the marked record.
    recorder.closed(SCOPE, ['k1']);
    expect(listWindowsOn(db).records.map((r) => r.backendRef)).toEqual(['k2']);
  });

  it('forget refuses while the connected host was not listed since it connected (a fresh run, a rebuilt attachment)', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    const id = recorder.records('p1')[0]!.id;
    const fresh = new TerminalRecorder({
      db: () => db,
      specOf: (x) => specs.get(x),
      scopeConnected: () => true,
      changed: (p) => changed.push(p),
    });
    changed.length = 0;
    expect(fresh.forget('p1', id)).toBe('unknown');
    // The same recorder after the attachment's provider ended (rebuilt): what it listed before is not known now.
    recorder.scopeEnded(SCOPE);
    recorder.listed(SCOPE, snapshot([]));
    recorder.scopeEnded(SCOPE);
    expect(recorder.forget('p1', id)).toBe('unknown');
    expect(listWindowsOn(db).records[0]!.closedAt).toBeNull();
    expect(changed).toEqual([]);
    // Once a complete listing no longer shows it, it can be forgotten.
    fresh.listed(SCOPE, snapshot([]));
    expect(fresh.forget('p1', id)).toBe('closed');
  });

  it('forgetting a marked record again tells nobody; a store failure throws rather than "not found"', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    const id = recorder.records('p1')[0]!.id;
    connected.clear();
    changed.length = 0;
    expect(recorder.forget('p1', id)).toBe('closed');
    expect(recorder.forget('p1', id)).toBe('closed');
    expect(changed).toEqual(['p1']);
    const warn = vi.fn();
    const broken = new TerminalRecorder({
      db: () => {
        throw new Error('disk gone');
      },
      specOf: () => SPEC,
      scopeConnected: () => false,
      changed: () => undefined,
      warn,
    });
    expect(() => broken.forget('p1', id)).toThrow('disk gone');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk gone'));
  });

  it('a closed-marked record is never rewritten by a listing that still shows its window', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }]));
    const id = recorder.records('p1')[0]!.id;
    connected.clear();
    expect(recorder.forget('p1', id)).toBe('closed');
    connected.add(SCOPE);
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1b')] }])); // its recorded pane closed
    expect(listWindowsOn(db).records).toEqual([expect.objectContaining({ id, backendRef: 'k1', closedAt: expect.any(String) })]);
  });

  it('a window that cannot be written is skipped and the rest of the listing is recorded; a relative cwd is no hint', () => {
    const warn = vi.fn();
    recorder = new TerminalRecorder({
      db: () => db,
      specOf: (x) => specs.get(x),
      scopeConnected: () => true,
      changed: (p) => changed.push(p),
      warn,
    });
    recorder.created(SCOPE, 'k1', '/bad\0dir'); // absolute, but the store refuses it
    recorder.created(SCOPE, 'k3', 'relative/dir');
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }, { id: 'w3', panes: [pane('k3')] }]));
    expect(recorder.records('p1').map((r) => [r.backendRef, r.directory])).toEqual([
      ['k2', '/work'],
      ['k3', '/work'],
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NUL'));
  });

  it('forget never touches an agent record', () => {
    const agent = insertWindowOn(db, {
      id: 'agent-1',
      projectId: 'p1',
      kind: 'agent',
      hostId: 'h-other',
      conn: { user: 'me', host: 'other', port: 22 },
      directory: '/work',
      harness: 'claude',
    });
    connected.clear();
    expect(recorder.forget('p1', agent.id)).toBe('not-found');
    expect(listWindowsOn(db).records).toEqual([expect.objectContaining({ id: 'agent-1', closedAt: null })]);
  });

  it('a failed write is reported and never throws into the listing', () => {
    const warn = vi.fn();
    const broken = new TerminalRecorder({
      db: () => {
        throw new Error('disk gone');
      },
      specOf: () => SPEC,
      scopeConnected: () => true,
      changed: () => undefined,
      warn,
    });
    expect(() => broken.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]))).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk gone'));
  });

  it('lists the recorded windows off the home with the scope id the renderer opens them by', () => {
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    const windows = terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'h-home', root: '/srv' }) }, 'p1');
    expect(windows).toEqual([expect.objectContaining({ hostId: 'h-other', backendRef: 'k1', scopeId: SCOPE })]);
    // A project whose home is now that host lists none (it is the home's own window).
    expect(terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'h-other', root: '/work' }) }, 'p1')).toEqual([]);
    expect(terminalWindowsOf({ recorder, homeOf: () => null }, 'p1')).toEqual([]);
  });
  describe('a window moved into a project (P4.6)', () => {
    it('is recorded under its new project at the home by its first terminal key, once, and found by that key', () => {
      recorder.movedIn('p2', 'local', { kind: 'local', rootPath: '/w' }, '/w', 'k9');
      recorder.movedIn('p2', 'local', { kind: 'local', rootPath: '/w' }, '/w', 'k9');
      expect(recorder.records('p2').map((r) => ({ host: r.hostId, ref: r.backendRef, conn: r.conn }))).toEqual([
        { host: 'local', ref: 'k9', conn: null },
      ]);
      expect(changed).toEqual(['p2']);
      expect(recorder.ownerOfKey('local', 'k9')).toBe('p2');
      expect(recorder.ownerOfKey('h-other', 'k9')).toBeNull();
      expect(recorder.ownerOfKey('local', 'k-none')).toBeNull();
      // Never offered as a tab: home windows are listed from the backend.
      expect(terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'local', root: '/w' }) as never }, 'p2')).toEqual([]);
    });

    it('a remote one keeps its typed address; leaves when the window closes or moves on at that home', () => {
      recorder.movedIn('p2', 'h-other', SPEC, '/work', 'k8');
      expect(recorder.records('p2')[0]).toMatchObject({ conn: { user: 'me', host: 'other', port: 22 } });
      recorder.closed('p2', ['k8']);
      expect(recorder.records('p2')).toEqual([]);
      expect(recorder.ownerOfKey('h-other', 'k8')).toBeNull();
    });

    it('only a terminal record names an owner (an agent record with the same reference never redirects)', () => {
      insertWindowOn(db, { id: 'agent-x', projectId: 'p3', kind: 'agent', hostId: 'local', directory: '/w', backendRef: 'k6', harness: 'claude' });
      expect(recorder.ownerOfKey('local', 'k6')).toBeNull();
      recorder.movedIn('p2', 'local', null, '/w', 'k6');
      expect(recorder.ownerOfKey('local', 'k6')).toBe('p2');
    });

    it('a closed-marked record names no owner', () => {
      recorder.movedIn('p2', 'local', null, '/w', 'k7');
      db.prepare("UPDATE agent_cockpit_windows SET closed_at = '2026-12-22T00:00:00Z'").run();
      expect(recorder.ownerOfKey('local', 'k7')).toBeNull();
    });
  });
});
