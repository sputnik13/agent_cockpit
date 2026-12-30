/**
 * Mux terminal windows on another host as records (plan Q2, risk 5): recorded on the first listing of an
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

  describe('a terminal that exited on its own', () => {
    const two = () => snapshot([{ id: 'w1', panes: [pane('k1')] }, { id: 'w2', panes: [pane('k2')] }]);
    const refs = () => recorder.records('p1').map((r) => r.backendRef);

    it('removes the record of the window the listing no longer shows, once, and only that one', () => {
      recorder.listed(SCOPE, two());
      changed.length = 0;
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w2', panes: [pane('k2')] }]));
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w2', panes: [pane('k2')] }]));
      recorder.closed(SCOPE, ['k1']); // a user close that raced the exit
      expect(refs()).toEqual(['k2']);
      expect(changed).toEqual(['p1']);
    });

    it('never touches a window on another host with the same pane key', () => {
      specs.set('p1\0h-third', SPEC);
      recorder.listed('p1\0h-third', snapshot([{ id: 'w1', panes: [pane('k1')] }]));
      recorder.listed(SCOPE, two());
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w2', panes: [pane('k2')] }]));
      expect(recorder.records('p1', 'h-third').map((r) => r.backendRef)).toEqual(['k1']);
      expect(recorder.records('p1', 'h-other').map((r) => r.backendRef)).toEqual(['k2']);
    });

    it('is harmless after a user close of the window', () => {
      recorder.listed(SCOPE, two());
      recorder.closed(SCOPE, ['k1']);
      changed.length = 0;
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w2', panes: [pane('k2')] }]));
      expect(refs()).toEqual(['k2']);
      expect(changed).toEqual([]);
    });

    it('keeps a window the listing still shows, whether by the exited key or by a live sibling pane', () => {
      recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }]));
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w1', panes: [pane('k1')] }]));
      expect(refs()).toEqual(['k1']);
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w1', panes: [pane('k1b')] }]));
      expect(refs()).toEqual(['k1b']); // the record followed the window
    });

    it('finds the window by any pane seen in it, and by a sibling the last listing did not see exit', () => {
      recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }]));
      // An agent-only remainder is still that window.
      recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('agent:a', 'agent')] }]));
      recorder.exited(SCOPE, 'k1', snapshot([{ id: 'w1', panes: [pane('agent:a', 'agent')] }]));
      expect(refs()).toEqual(['k1']);
      recorder.exited(SCOPE, 'k1b', snapshot([]));
      expect(refs()).toEqual([]);
    });

    it('a listing answered late never records the ended window again', () => {
      recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1'), pane('k1b')] }]));
      recorder.exited(SCOPE, 'k1', snapshot([]));
      recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1b')] }]));
      expect(refs()).toEqual([]);
    });

    it('leaves a record marked closed, and an agent record, as they are', () => {
      insertWindowOn(db, { id: 'agent-1', projectId: 'p1', kind: 'agent', hostId: 'h-other', conn: { user: 'me', host: 'other', port: 22 }, directory: '/work', backendRef: 'k1', harness: 'claude' });
      recorder.listed(SCOPE, two());
      connected.clear();
      recorder.forget('p1', recorder.records('p1')[0]!.id);
      changed.length = 0;
      recorder.exited(SCOPE, 'k1', snapshot([]));
      expect(listWindowsOn(db).records.map((r) => r.id)).toContain('agent-1');
      expect(refs()).toEqual(['k1', 'k2']);
      expect(changed).toEqual([]);
    });

    it('does nothing for a home scope, whose moved-in record stays', () => {
      recorder.movedIn('p1', 'local', null, '/w', 'k9');
      changed.length = 0;
      recorder.exited('p1', 'k9', snapshot([]));
      expect(recorder.records('p1').map((r) => r.backendRef)).toEqual(['k9']);
      expect(changed).toEqual([]);
    });

    it('a failed delete is logged, never thrown', () => {
      const warn = vi.fn();
      recorder = new TerminalRecorder({ db: () => db, specOf: (x) => specs.get(x), scopeConnected: () => true, changed: (p) => changed.push(p), warn });
      recorder.listed(SCOPE, two());
      db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON agent_cockpit_windows BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
      changed.length = 0;
      expect(() => recorder.exited(SCOPE, 'k1', snapshot([]))).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk I/O'));
      expect(changed).toEqual([]);
    });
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
    // Each carries the location the panels follow to: its own directory on its own host (the window rule), never
    // the project folder's, even where the same path exists there.
    expect(windows[0]!.location).toEqual({ hostId: 'h-other', root: windows[0]!.directory });
    expect(
      terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'h-home', root: windows[0]!.directory }) }, 'p1')[0]!.location,
    ).toEqual({ hostId: 'h-other', root: windows[0]!.directory });
    // A project whose home is now that host lists none (it is the home's own window).
    expect(terminalWindowsOf({ recorder, homeOf: () => ({ hostId: 'h-other', root: '/work' }) }, 'p1')).toEqual([]);
    expect(terminalWindowsOf({ recorder, homeOf: () => null }, 'p1')).toEqual([]);
  });
  describe('a window moved into a project', () => {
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

    it('a failed write after a move is logged, never thrown (the move is done)', () => {
      failInsertsOf(db, 'k5');
      expect(() => recorder.movedIn('p2', 'local', null, '/w', 'k5')).not.toThrow();
      expect(recorder.records('p2')).toEqual([]);
      expect(changed).toEqual([]);
    });

    it('a closed-marked record names no owner', () => {
      recorder.movedIn('p2', 'local', null, '/w', 'k7');
      db.prepare("UPDATE agent_cockpit_windows SET closed_at = '2026-12-22T00:00:00Z'").run();
      expect(recorder.ownerOfKey('local', 'k7')).toBeNull();
    });
  });

  describe('a project deleted with "Keep windows" (keptAtHome)', () => {
    it('records each home window once by its key, keeps one already recorded, and tells the project once', () => {
      recorder.movedIn('p2', 'local', null, '/w', 'k1');
      changed.length = 0;
      expect(recorder.keptAtHome('p2', 'local', { kind: 'local', rootPath: '/w' }, '/w', ['k1', 'k2', 'k3'])).toBe(2);
      expect(recorder.records('p2').map((r) => r.backendRef).sort()).toEqual(['k1', 'k2', 'k3']);
      expect(changed).toEqual(['p2']);
      expect(recorder.keptAtHome('p2', 'local', null, '/w', [])).toBe(0);
      expect(changed).toEqual(['p2']);
    });

    it('a remote one keeps its typed address', () => {
      recorder.keptAtHome('p2', 'h-other', SPEC, '/work', ['k4']);
      expect(recorder.records('p2')[0]).toMatchObject({ hostId: 'h-other', directory: '/work', conn: { user: 'me', host: 'other', port: 22 } });
    });

    it('a failed insert throws and writes nothing, not even the windows before it', () => {
      failInsertsOf(db, 'k2');
      expect(() => recorder.keptAtHome('p2', 'local', null, '/w', ['k1', 'k2', 'k3'])).toThrow(/disk I\/O/);
      expect(listWindowsOn(db, {}).records).toEqual([]);
      expect(changed).toEqual([]);
    });

    it('a directory that is not absolute (a remote path stored as `repo`) throws and writes nothing', () => {
      expect(() => recorder.keptAtHome('p2', 'h-other', SPEC, 'repo', ['k1'])).toThrow(/not absolute/);
      expect(listWindowsOn(db, {}).records).toEqual([]);
    });
  });
});

/**
 * Every terminal keeps the folder it was created in. A window on the project folder's host has no window record
 * (an older build would list one as an orphan), so its panes' folders are kept by pane key in their own table.
 */
describeDb("a terminal's folder on the project folder's host", () => {
  let db: DB;
  let changed: string[];
  let warned: string[];
  let recorder: TerminalRecorder;
  const homes = new Map<string, string>([
    ['p1', 'local'],
    ['p2', 'local'],
    ['p3', 'h-other'],
  ]);

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    changed = [];
    warned = [];
    recorder = new TerminalRecorder({
      db: () => db,
      specOf: () => SPEC,
      scopeConnected: () => true,
      changed: (p) => changed.push(p),
      homeHostOf: (p) => homes.get(p) ?? null,
      warn: (m) => warned.push(m),
    });
  });
  afterEach(() => db.close());

  it('is kept by pane key, with no window record written', () => {
    recorder.created('p1', 't1', '/work/api');
    recorder.created('p1', 't2', '/work/web');
    expect(recorder.folders('p1')).toEqual({ t1: '/work/api', t2: '/work/web' });
    expect(recorder.folders('p2')).toEqual({});
    expect(listWindowsOn(db, {}).records).toEqual([]);
    expect(changed).toEqual(['p1', 'p1']);
  });

  it('is not kept for a relative folder or a project main does not know', () => {
    recorder.created('p1', 't1', 'relative');
    recorder.created('nope', 't1', '/work/api');
    expect(recorder.folders('p1')).toEqual({});
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_terminal_folders').get()).toEqual({ n: 0 });
    expect(changed).toEqual([]);
  });

  it("a window on another host keeps its folder in its record, never in the home table", () => {
    recorder.created(SCOPE, 'k1', '/work/sub');
    recorder.listed(SCOPE, snapshot([{ id: 'w1', panes: [pane('k1')] }]));
    expect(recorder.records('p1')[0]).toMatchObject({ directory: '/work/sub' });
    expect(recorder.folders('p1')).toEqual({});
  });

  it("a split pane takes its source pane's folder; a split of an unknown pane keeps nothing", () => {
    recorder.created('p1', 't1', '/work/api');
    recorder.split('p1', 't1', 't1-split');
    recorder.split('p1', 'unknown', 't9');
    recorder.split(SCOPE, 't1', 't-away');
    expect(recorder.folders('p1')).toEqual({ t1: '/work/api', 't1-split': '/work/api' });
  });

  it('leaves with its window when the window is closed, and only that window', () => {
    recorder.created('p1', 't1', '/work/api');
    recorder.created('p1', 't2', '/work/web');
    recorder.created('p2', 't1', '/other');
    changed.length = 0;
    recorder.closed('p1', ['t1']);
    expect(recorder.folders('p1')).toEqual({ t2: '/work/web' });
    expect(recorder.folders('p2')).toEqual({ t1: '/other' });
    expect(changed).toEqual(['p1']);
  });

  it('follows a window moved to another project on the same host', () => {
    recorder.created('p1', 't1', '/work/api');
    recorder.movedOut('p1', ['t1']);
    expect(recorder.folders('p1')).toEqual({});
    recorder.movedIn('p2', 'local', null, '/other', 't1');
    expect(recorder.folders('p2')).toEqual({ t1: '/work/api' });
    // Held once: a later, unrelated window that reuses the key takes nothing from the first move.
    recorder.closed('p2', ['t1']);
    recorder.movedIn('p2', 'local', null, '/other', 't1');
    expect(recorder.folders('p2')).toEqual({});
  });

  it("is not written under a project whose own folder is on another host than the window's", () => {
    recorder.created('p1', 't1', '/work/api');
    recorder.movedOut('p1', ['t1']);
    recorder.movedIn('p3', 'local', null, '/other', 't1');
    expect(recorder.folders('p3')).toEqual({});
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_terminal_folders').get()).toEqual({ n: 0 });
  });

  it('a failed write is logged and never throws', () => {
    db.exec("CREATE TRIGGER fail_folder BEFORE INSERT ON agent_cockpit_terminal_folders BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    expect(() => recorder.created('p1', 't1', '/work/api')).not.toThrow();
    expect(warned.join('\n')).toMatch(/terminal folder not saved: .*disk I\/O/);
    expect(changed).toEqual([]);
  });

  it('keeps nothing when main was not told where projects are (an older wiring)', () => {
    const plain = new TerminalRecorder({ db: () => db, specOf: () => SPEC, scopeConnected: () => true, changed: () => {} });
    plain.created('p1', 't1', '/work/api');
    expect(plain.folders('p1')).toEqual({});
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_terminal_folders').get()).toEqual({ n: 0 });
  });
});

/** Make every insert of a window record with `backendRef` fail as a store error would (busy, full, I/O). */
function failInsertsOf(db: DB, backendRef: string): void {
  db.exec(
    `CREATE TRIGGER fail_insert BEFORE INSERT ON agent_cockpit_windows WHEN NEW.backend_ref = '${backendRef}' ` +
      `BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
  );
}
