/**
 * Host derivation (step 3c): hosts come from the projects by the SSH pool key, each
 * gets a stable id and a display name, its state is its HostConnection's own, and
 * Connect, Disconnect and rename touch only what they say. Add host and address edits
 * (package H5): an added host is listed with no project; an edit is previewed, needs the
 * preview's token, disconnects the host's open projects before anything is written, and
 * writes nothing when the state moved. Fakes for the store, the identity resolver and
 * the sessions; the records follow the real store's contract.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionSpec, ConnectionStatus, RemoteConnectionSpec } from '@shared/providers/types';
import { LOCAL_HOST_ID, type HostAddress, type HostUses } from '@shared/hosts';
import type { HostEditWrite, HostRecord, HostRemoveWrite } from '../store/hosts';
import { HostEditChangedError, HostsService, type HostIdentity, type HostsServiceDeps } from './hostsService';

const remote = (host: string, remotePath: string, extra: Partial<RemoteConnectionSpec> = {}): RemoteConnectionSpec => ({
  kind: 'remote',
  host,
  user: 'dev',
  port: 22,
  remotePath,
  ...extra,
});

/**
 * `~/.ssh/config`: the alias `box` resolves to `box.example.com`; the alias `keyed` resolves to `keyed.example.com`
 * with the identity file `/k/keyed`; everything else is itself.
 */
function identify(spec: HostAddress): HostIdentity {
  const host = spec.host === 'box' || spec.host === 'keyed' ? `${spec.host}.example.com` : spec.host;
  const identityPath = spec.identityPath ?? (spec.host === 'keyed' ? '/k/keyed' : undefined);
  const target = { user: spec.user, host, port: spec.port, identityPath };
  return { key: JSON.stringify([target.user, target.host, target.port, target.identityPath ?? null]), target };
}

function harness(projects: Array<{ id: string; connection: ConnectionSpec }>, extra: Partial<HostsServiceDeps> = {}) {
  const records: HostRecord[] = [];
  const addresses = new Map<string, HostAddress>();
  let n = 0;
  const statusListeners = new Set<(key: string, status: ConnectionStatus) => void>();
  const live = new Map<string, ConnectionStatus>();
  const open = new Set<string>();
  /** The order of session teardown and store writes. */
  const events: string[] = [];
  const connect = vi.fn(async (id: string) => {
    if (id === 'fails') throw new Error('ssh refused');
    open.add(id);
  });
  const disconnect = vi.fn(async (id: string) => {
    events.push(`disconnect:${id}`);
    open.delete(id);
  });
  const close = vi.fn(async (id: string) => {
    events.push(`close:${id}`);
    open.delete(id);
  });
  const ensure = (keys: readonly string[]): HostRecord[] => {
    for (const key of keys) {
      if (!records.some((r) => r.identityKey === key))
        records.push({ id: `host-${++n}`, identityKey: key, label: null, createdAt: `t${n}` });
    }
    return records.map((r) => ({ ...r }));
  };
  const applyEdit = vi.fn((write: HostEditWrite) => {
    events.push('write');
    for (const p of write.projects) {
      const at = projects.findIndex((x) => x.id === p.id);
      if (JSON.stringify(projects[at]!.connection) !== JSON.stringify(p.expect)) throw new Error('conflict');
      projects[at] = { id: p.id, connection: p.connection };
    }
    if (write.rekey) records.find((r) => r.id === write.rekey!.hostId)!.identityKey = write.rekey.identityKey;
    if (write.address) addresses.set(write.address.hostId, write.address.address);
  });
  const uses = new Map<string, HostUses>();
  /** Follows the real store: checks the projects and what names the host again, then drops the address and name. */
  const remove = vi.fn((write: HostRemoveWrite) => {
    events.push('remove');
    const record = records.find((r) => r.id === write.hostId);
    if (!record) throw new Error(`unknown host: ${write.hostId}`);
    const stored = addresses.get(write.hostId);
    if (!stored || JSON.stringify(stored) !== JSON.stringify(write.expect)) throw new Error('changed');
    for (const p of projects) {
      if (p.connection.kind === 'remote' && write.keyOf(p.connection) === record.identityKey) {
        throw new Error('a project uses this host: it was not removed');
      }
    }
    const u = uses.get(write.hostId);
    if (u && u.windows + u.orphanWindows + u.pins + u.notes > 0) throw new Error('in use');
    addresses.delete(write.hostId);
    record.label = null;
  });
  const projectsChanged = vi.fn();
  const forgetActive = vi.fn<(ids: readonly string[]) => void>();
  const deps: HostsServiceDeps = {
    listProjects: () => projects,
    records: {
      ensure,
      setLabel: (id, label) => {
        const r = records.find((x) => x.id === id);
        if (!r) return false;
        r.label = label;
        return true;
      },
      addresses: () => addresses,
      add: ({ identityKey, label, address }) => {
        ensure([identityKey]);
        const r = records.find((x) => x.identityKey === identityKey)!;
        if (label !== null) r.label = label;
        addresses.set(r.id, address);
        return { ...r };
      },
      applyEdit,
      uses: () => uses,
      remove,
    },
    identify,
    hostStatus: (key) => live.get(key),
    onHostStatus: (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    sessions: { connect, disconnect, close, isOpen: (id) => open.has(id), forgetActive },
    projectsChanged,
    ...extra,
  };
  const emit = (key: string, status: ConnectionStatus): void => {
    live.set(key, status);
    for (const l of statusListeners) l(key, status);
  };
  return {
    service: new HostsService(deps),
    records,
    addresses,
    emit,
    live,
    open,
    events,
    connect,
    disconnect,
    close,
    applyEdit,
    projectsChanged,
    forgetActive,
    projects,
    uses,
    remove,
  };
}

describe('host derivation', () => {
  it('two projects on one host make one host; local projects make this computer', () => {
    const { service } = harness([
      { id: 'l1', connection: { kind: 'local', rootPath: '/a' } },
      { id: 'r1', connection: remote('build.example.com', '/srv/1') },
      { id: 'r2', connection: remote('build.example.com', '/srv/2') },
      { id: 'l2', connection: { kind: 'local', rootPath: '/b' } },
    ]);
    const hosts = service.list();
    expect(hosts.map((h) => [h.hostId, h.kind, h.projectIds])).toEqual([
      [LOCAL_HOST_ID, 'local', ['l1', 'l2']],
      ['host-1', 'remote', ['r1', 'r2']],
    ]);
    expect(hosts[0]).toMatchObject({ shortCode: 'loc', hue: null, state: 'connected', address: null });
    expect(hosts[1]).toMatchObject({
      name: 'build.example.com',
      named: false,
      shortCode: 'bui',
      hue: 1,
      address: 'dev@build.example.com:22',
      target: 'dev@build.example.com:22',
      state: 'disconnected',
      since: null,
    });
  });

  it('an alias and the name it resolves to are one host, named as the first project typed it', () => {
    const { service } = harness([
      { id: 'p1', connection: remote('box', '/srv/1') },
      { id: 'p2', connection: remote('box.example.com', '/srv/2') },
    ]);
    const hosts = service.list();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({
      name: 'box',
      address: 'dev@box:22',
      target: 'dev@box.example.com:22',
      projectIds: ['p1', 'p2'],
    });
  });

  it('another account or identity file on the same machine is another host (the pool key differs)', () => {
    const { service } = harness([
      { id: 'p1', connection: remote('box', '/srv/1') },
      { id: 'p2', connection: remote('box', '/srv/2', { user: 'ops' }) },
      { id: 'p3', connection: remote('box', '/srv/3', { identityPath: '/k/other' }) },
    ]);
    const hosts = service.list();
    expect(hosts.map((h) => h.projectIds)).toEqual([['p1'], ['p2'], ['p3']]);
    // Unique short codes, hues in order.
    expect(hosts.map((h) => h.shortCode)).toEqual(['box', 'bo2', 'bo3']);
    expect(hosts.map((h) => h.hue)).toEqual([1, 2, 3]);
    expect(hosts[2]!.identityFile).toBe('/k/other');
  });

  it('a host keeps its id and hue when another host loses its projects', () => {
    const projects: Array<{ id: string; connection: ConnectionSpec }> = [
      { id: 'a', connection: remote('alpha', '/srv/a') },
      { id: 'b', connection: remote('beta', '/srv/b') },
    ];
    const { service } = harness(projects);
    const before = service.list().find((h) => h.name === 'beta')!;
    projects.splice(0, 1);
    const after = service.list();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ hostId: before.hostId, hue: before.hue });
  });

  it("a host's state is its connection's own, with the time it began", () => {
    const { service, emit } = harness([{ id: 'r', connection: remote('box', '/srv/r') }]);
    const key = identify(remote('box', '/srv/r')).key;
    const changed = vi.fn();
    service.onChanged(changed);
    emit(key, { state: 'failed', detail: 'auth failed', since: '2026-01-01T00:00:00.000Z' });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(service.list()[0]).toMatchObject({ state: 'failed', detail: 'auth failed', since: '2026-01-01T00:00:00.000Z' });
  });

  it('a state read without a transition has no start time', () => {
    const { service, live } = harness([{ id: 'r', connection: remote('box', '/srv/r') }]);
    live.set(identify(remote('box', '/srv/r')).key, { state: 'connected', since: 'read-time' });
    expect(service.list()[0]).toMatchObject({ state: 'connected', since: null });
  });
});

describe('host actions', () => {
  it('Connect connects every project of the host and reports each failure', async () => {
    const { service, connect } = harness([
      { id: 'ok', connection: remote('box', '/srv/1') },
      { id: 'fails', connection: remote('box', '/srv/2') },
      { id: 'elsewhere', connection: remote('other', '/srv/3') },
    ]);
    const host = service.list()[0]!;
    const result = await service.connect(host.hostId);
    expect(connect.mock.calls.map((c) => c[0])).toEqual(['ok', 'fails']);
    expect(result).toEqual({ projectIds: ['ok', 'fails'], failures: [{ projectId: 'fails', message: 'ssh refused' }] });
  });

  it('Disconnect disconnects only the open projects of the host', async () => {
    const { service, open, disconnect } = harness([
      { id: 'a', connection: remote('box', '/srv/1') },
      { id: 'b', connection: remote('box', '/srv/2') },
      { id: 'c', connection: remote('other', '/srv/3') },
    ]);
    open.add('a');
    open.add('c');
    const result = await service.disconnect(service.list()[0]!.hostId);
    expect(disconnect.mock.calls.map((c) => c[0])).toEqual(['a']);
    expect(result).toEqual({ projectIds: ['a'], failures: [] });
    expect(open.has('c')).toBe(true);
  });

  it('this computer and unknown ids are refused', async () => {
    const { service } = harness([{ id: 'l', connection: { kind: 'local', rootPath: '/a' } }]);
    await expect(service.connect(LOCAL_HOST_ID)).rejects.toThrow(/this computer/);
    await expect(service.disconnect('nope')).rejects.toThrow(/unknown host/);
    expect(() => service.rename(LOCAL_HOST_ID, 'x')).toThrow(/this computer/);
  });

  it('rename names the host, re-derives its short code, and an empty name restores the default', () => {
    const { service } = harness([{ id: 'r', connection: remote('box', '/srv/r') }]);
    const changed = vi.fn();
    service.onChanged(changed);
    const id = service.list()[0]!.hostId;
    expect(service.rename(id, '  GPU   rig ')).toMatchObject({ hostId: id, name: 'GPU rig', named: true, shortCode: 'gpu' });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(service.rename(id, '')).toMatchObject({ name: 'box', named: false, shortCode: 'box' });
    expect(() => service.rename(id, 'x'.repeat(65))).toThrow(/at most 64/);
    expect(() => service.rename(id, 42)).toThrow(/invalid host name/);
  });
});

describe('Add host', () => {
  it('an added host is listed with no project, under its own record, and has nothing to connect', async () => {
    const { service, addresses } = harness([{ id: 'r', connection: remote('other', '/srv/r') }]);
    const added = service.add('  GPU  box ', { user: ' ops ', host: 'gpu.example.com', port: 2222, identityPath: ' /k/gpu ' });
    expect(added).toMatchObject({
      kind: 'remote',
      name: 'GPU box',
      named: true,
      address: 'ops@gpu.example.com:2222',
      addressFields: { user: 'ops', host: 'gpu.example.com', port: 2222, identityPath: '/k/gpu' },
      identityFile: '/k/gpu',
      projectIds: [],
      state: 'disconnected',
    });
    expect(addresses.get(added.hostId)).toEqual({ user: 'ops', host: 'gpu.example.com', port: 2222, identityPath: '/k/gpu' });
    expect(service.list().map((h) => h.hostId)).toEqual(['host-1', added.hostId]);
    await expect(service.connect(added.hostId)).rejects.toThrow(/no project uses GPU box yet/);
  });

  it('an unnamed added host is named by its host as typed', () => {
    const { service } = harness([]);
    expect(service.add(null, { user: 'dev', host: 'box', port: 22 })).toMatchObject({
      name: 'box',
      named: false,
      target: 'dev@box.example.com:22',
    });
  });

  it('an address that is already a listed host is refused (an alias and its name are one host); nothing is stored', () => {
    const { service, addresses } = harness([{ id: 'p', connection: remote('box', '/srv/p') }]);
    expect(() => service.add(null, { user: 'dev', host: 'box.example.com', port: 22 })).toThrow(
      /dev@box.example.com:22 is already the host box/,
    );
    expect(addresses.size).toBe(0);
  });

  it('an address remembered from removed projects comes back with its id and hue', () => {
    const projects: Array<{ id: string; connection: ConnectionSpec }> = [
      { id: 'a', connection: remote('alpha', '/srv/a') },
      { id: 'b', connection: remote('beta', '/srv/b') },
    ];
    const { service } = harness(projects);
    const alpha = service.list()[0]!;
    projects.splice(0, 1);
    expect(service.list().map((h) => h.name)).toEqual(['beta']);
    expect(service.add(null, { user: 'dev', host: 'alpha', port: 22 })).toMatchObject({ hostId: alpha.hostId, hue: alpha.hue });
  });

  it('refuses invalid addresses and names', () => {
    const { service } = harness([]);
    for (const bad of [
      null,
      { user: '', host: 'h', port: 22 },
      { user: 'u', host: '', port: 22 },
      { user: 'u', host: 'two words', port: 22 },
      { user: 'u', host: '-oProxyCommand=x', port: 22 },
      { user: 'u@x', host: 'h', port: 22 },
      { user: 'u', host: 'h\u0007', port: 22 },
      { user: 'u', host: 'h', port: 0 },
      { user: 'u', host: 'h', port: 70000 },
      { user: 'u', host: 'h', port: '22' },
      { user: 'u', host: 'h', port: 22, identityPath: 7 },
      { user: 'u', host: 'h:2222', port: 22 },
      { user: 'u', host: 'h/x', port: 22 },
      { user: 'u', host: '[::1]', port: 22 },
      { user: 'u', host: '::1', port: 22 },
      { user: 'u', host: '.h', port: 22 },
      { user: 'u', host: 'bo\u200bx', port: 22 }, // zero-width space
      { user: 'u', host: 'box\u202e', port: 22 }, // bidi override
      { user: 'u', host: 'box\u{e0041}', port: 22 }, // tag character
      { user: 'u', host: '\u0430pple.example.com', port: 22 }, // Cyrillic look-alike
      { user: 'u:x', host: 'h', port: 22 },
      { user: 'u/x', host: 'h', port: 22 },
      { user: '\u200bu', host: 'h', port: 22 },
      { user: 'u', host: 'h', port: 22, identityPath: '/k/\u202eid' },
    ]) {
      expect(() => service.add(null, bad), JSON.stringify(bad)).toThrow();
    }
    expect(() => service.add('x'.repeat(65), { user: 'u', host: 'h', port: 22 })).toThrow(/at most 64/);
    expect(service.list()).toEqual([]);
  });
});

describe('address edit', () => {
  const twoOnBox = () =>
    harness([
      { id: 'a', connection: remote('box', '/srv/a') },
      { id: 'b', connection: remote('box.example.com', '/srv/b', { identityPath: undefined }) },
      { id: 'c', connection: remote('other', '/srv/c') },
    ]);

  it('the preview names every project of the host with its address before and after, and the open ones', () => {
    const { service, open } = twoOnBox();
    open.add('b');
    open.add('c');
    const id = service.list()[0]!.hostId;
    const preview = service.previewEdit(id, { user: 'ops', host: 'box2', port: 2200 });
    expect(preview).toMatchObject({
      hostId: id,
      from: 'dev@box:22',
      to: 'ops@box2:2200',
      outcome: 'new-identity',
      joins: null,
      projects: [
        { projectId: 'a', from: 'dev@box:22', to: 'ops@box2:2200' },
        { projectId: 'b', from: 'dev@box.example.com:22', to: 'ops@box2:2200' },
      ],
      disconnects: ['b'],
    });
    expect(preview.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('outcomes: the same machine keeps the identity; another known host is joined; otherwise a new identity', () => {
    const { service } = twoOnBox();
    const [box, other] = service.list();
    expect(service.previewEdit(box!.hostId, { user: 'dev', host: 'box.example.com', port: 22 }).outcome).toBe('same-host');
    expect(service.previewEdit(box!.hostId, { user: 'dev', host: 'other', port: 22 })).toMatchObject({
      outcome: 'joins-host',
      joins: { hostId: other!.hostId, name: 'other' },
    });
    expect(service.previewEdit(box!.hostId, { user: 'dev', host: 'fresh', port: 22 }).outcome).toBe('new-identity');
  });

  it('refuses this computer, an unknown host, an unchanged address and projects that would split', () => {
    const { service } = harness([
      { id: 'l', connection: { kind: 'local', rootPath: '/l' } },
      { id: 'a', connection: remote('box', '/srv/a') },
      { id: 'b', connection: remote('box', '/srv/b', { identityPath: '/k/b' }) },
      { id: 'c', connection: remote('solo', '/srv/c') },
    ]);
    const solo = service.list().find((h) => h.name === 'solo')!;
    expect(() => service.previewEdit(LOCAL_HOST_ID, { user: 'u', host: 'h', port: 22 })).toThrow(/this computer/);
    expect(() => service.previewEdit('nope', { user: 'u', host: 'h', port: 22 })).toThrow(/unknown host/);
    expect(() => service.previewEdit(solo.hostId, { user: 'dev', host: 'solo', port: 22 })).toThrow(/already dev@solo:22/);
    expect(() => service.previewEdit(solo.hostId, { user: 'dev', host: 'solo', port: 'x' })).toThrow(/port/);
    // One host only through `~/.ssh/config`: the alias supplies the key the other project names. Moved to a
    // plain name, they would be two hosts, so the edit is refused (each project can be edited on its own).
    const { service: s2 } = harness([
      { id: 'a', connection: remote('keyed', '/srv/a') },
      { id: 'b', connection: remote('keyed.example.com', '/srv/b', { identityPath: '/k/keyed' }) },
    ]);
    const host = s2.list()[0]!;
    expect(host.projectIds).toEqual(['a', 'b']);
    expect(() => s2.previewEdit(host.hostId, { user: 'dev', host: 'plain', port: 22 })).toThrow(/would be on different hosts/);
  });

  it('confirm required: no token, or a token that is not the current preview, disconnects nothing and writes nothing', async () => {
    const { service, open, events, applyEdit, forgetActive } = twoOnBox();
    open.add('a');
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    for (const token of [undefined, '', 42, 'f'.repeat(64)]) {
      await expect(service.editAddress(id, to, token)).rejects.toThrow(token === 'f'.repeat(64) ? HostEditChangedError : /confirmation/);
    }
    // A token for another address is not a confirmation of this one.
    const other = service.previewEdit(id, { user: 'ops', host: 'box3', port: 2200 }).token;
    await expect(service.editAddress(id, to, other)).rejects.toThrow(HostEditChangedError);
    expect(events).toEqual([]);
    expect(applyEdit).not.toHaveBeenCalled();
    expect(forgetActive).not.toHaveBeenCalled();
    expect(open.has('a')).toBe(true);
  });

  it('a project changed after the preview makes the token stale: nothing happens', async () => {
    const { service, projects, events, applyEdit } = twoOnBox();
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    const { token } = service.previewEdit(id, to);
    projects[0] = { id: 'a', connection: remote('box', '/srv/a-moved') };
    await expect(service.editAddress(id, to, token)).rejects.toThrow(HostEditChangedError);
    expect(events).toEqual([]);
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it('disconnect before change: every open project disconnects (the normal edge) and is evicted before the write', async () => {
    const { service, open, events, projectsChanged, projects, forgetActive, disconnect } = twoOnBox();
    open.add('a');
    open.add('b');
    open.add('c');
    const before = service.list()[0]!;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    const { token } = service.previewEdit(before.hostId, to);
    const changed = vi.fn();
    service.onChanged(changed);
    const result = await service.editAddress(before.hostId, to, token);
    expect(events.indexOf('write')).toBe(events.length - 1);
    expect(events.slice(0, -1).sort()).toEqual(['close:a', 'close:b', 'disconnect:a', 'disconnect:b']);
    expect(events.indexOf('disconnect:a')).toBeLessThan(events.indexOf('close:a'));
    expect(open.has('c')).toBe(true); // another host's project is untouched
    expect(result.disconnected.sort()).toEqual(['a', 'b']);
    expect(result.projectIds).toEqual(['a', 'b']);
    // Only user, host and port changed; the path and the rest are kept.
    expect(projects.slice(0, 2).map((p) => p.connection)).toEqual([
      { kind: 'remote', host: 'box2', user: 'ops', port: 2200, remotePath: '/srv/a' },
      { kind: 'remote', host: 'box2', user: 'ops', port: 2200, remotePath: '/srv/b', identityPath: undefined },
    ]);
    // Same id, name and hue; a default name follows the new address (so the short code can change).
    expect(result.host).toMatchObject({ hostId: before.hostId, hue: before.hue, name: 'box2', address: 'ops@box2:2200', projectIds: ['a', 'b'] });
    expect(changed).toHaveBeenCalled();
    expect(projectsChanged).toHaveBeenCalledTimes(1);
    // The remembered active project of the host is forgotten before anything disconnects (no restore reconnects it).
    expect(forgetActive).toHaveBeenCalledTimes(1);
    expect(forgetActive).toHaveBeenCalledWith(['a', 'b']);
    expect(forgetActive.mock.invocationCallOrder[0]!).toBeLessThan(disconnect.mock.invocationCallOrder[0]!);
  });

  it('the stricter address rules apply to new input only: a host already named otherwise stays editable', async () => {
    const { service } = harness([{ id: 'a', connection: remote('b\u00fcro', '/srv/a') }]); // made by a project's dialog
    const host = service.list()[0]!;
    expect(host.address).toBe('dev@b\u00fcro:22'); // listed as it is
    // Only the port changes: the existing host name is kept although new input like it is refused.
    const keep = { user: 'dev', host: 'b\u00fcro', port: 2200 };
    expect(service.previewEdit(host.hostId, keep).to).toBe('dev@b\u00fcro:2200');
    expect(() => service.previewEdit(host.hostId, { user: 'dev', host: 'n\u00e9w', port: 22 })).toThrow(/ASCII/);
  });

  it('a named host keeps its name and short code through a new identity', async () => {
    const { service } = twoOnBox();
    const id = service.list()[0]!.hostId;
    service.rename(id, 'Build');
    const to = { user: 'dev', host: 'elsewhere', port: 22 };
    const result = await service.editAddress(id, to, service.previewEdit(id, to).token);
    expect(result.host).toMatchObject({ hostId: id, name: 'Build', shortCode: 'bui', named: true });
  });

  it('joining another host moves the projects to it; the edited host leaves the list', async () => {
    const { service } = twoOnBox();
    const [box, other] = service.list();
    const to = { user: 'dev', host: 'other', port: 22 };
    const result = await service.editAddress(box!.hostId, to, service.previewEdit(box!.hostId, to).token);
    expect(result.host).toMatchObject({ hostId: other!.hostId, projectIds: ['a', 'b', 'c'] });
    expect(service.list().map((h) => h.hostId)).toEqual([other!.hostId]);
  });

  it('a project changed while the host disconnected writes nothing (the plan is checked again before the write)', async () => {
    const { service, open, disconnect, projects, applyEdit } = twoOnBox();
    open.add('a');
    disconnect.mockImplementationOnce(async (id: string) => {
      open.delete(id);
      projects[1] = { id: 'b', connection: remote('box', '/srv/b-moved') }; // edited elsewhere meanwhile
    });
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    await expect(service.editAddress(id, to, service.previewEdit(id, to).token)).rejects.toThrow(
      /changed while its projects disconnected/,
    );
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it('a failed disconnect writes nothing', async () => {
    const { service, open, disconnect, applyEdit } = twoOnBox();
    open.add('a');
    disconnect.mockRejectedValueOnce(new Error('stuck'));
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    await expect(service.editAddress(id, to, service.previewEdit(id, to).token)).rejects.toThrow(
      /could not disconnect a: stuck: the address was not changed/,
    );
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it('a refused edit after a project was already closed still tells the windows to re-read the projects', async () => {
    const { service, open, disconnect, projectsChanged, applyEdit } = twoOnBox();
    open.add('a');
    open.add('b');
    disconnect.mockImplementation(async (id: string) => {
      if (id === 'b') throw new Error('stuck');
      open.delete(id);
    });
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    const changed = vi.fn();
    service.onChanged(changed);
    await expect(service.editAddress(id, to, service.previewEdit(id, to).token)).rejects.toThrow(/could not disconnect b/);
    expect(applyEdit).not.toHaveBeenCalled();
    expect(projectsChanged).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalled();
    // A refusal before anything was disconnected tells nobody.
    projectsChanged.mockClear();
    await expect(service.editAddress(id, to, 'f'.repeat(64))).rejects.toThrow(HostEditChangedError);
    expect(projectsChanged).not.toHaveBeenCalled();
  });

  it('a write that throws after the projects were closed still tells the windows to re-read the projects', async () => {
    const { service, open, projectsChanged, applyEdit } = twoOnBox();
    open.add('a');
    applyEdit.mockImplementationOnce(() => {
      throw new Error('conflict');
    });
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    await expect(service.editAddress(id, to, service.previewEdit(id, to).token)).rejects.toThrow(/conflict/);
    expect(open.has('a')).toBe(false);
    expect(projectsChanged).toHaveBeenCalledTimes(1);
  });

  it('the token covers which projects disconnect: one opened after the preview refuses the edit before anything', async () => {
    const { service, open, events, applyEdit } = twoOnBox();
    open.add('a');
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    const { token, disconnects } = service.previewEdit(id, to);
    expect(disconnects).toEqual(['a']);
    open.add('b'); // connected after the user read the preview
    await expect(service.editAddress(id, to, token)).rejects.toThrow(HostEditChangedError);
    expect(events).toEqual([]);
    expect(applyEdit).not.toHaveBeenCalled();
    expect(open.has('b')).toBe(true);
  });

  it('a project the preview did not list that connects during the edit is never disconnected', async () => {
    const { service, open, close, events, applyEdit } = twoOnBox();
    open.add('a');
    close.mockImplementationOnce(async (id: string) => {
      events.push(`close:${id}`);
      open.delete(id);
      open.add('b'); // b connects while a is being dropped
    });
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    await expect(service.editAddress(id, to, service.previewEdit(id, to).token)).rejects.toThrow(
      /another project of the host connected/,
    );
    expect(events).toEqual(['disconnect:a', 'close:a']);
    expect(open.has('b')).toBe(true);
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it('a project that reconnects during the edit is disconnected again; one that keeps reconnecting writes nothing', async () => {
    const { service, open, close, applyEdit } = twoOnBox();
    open.add('a');
    const id = service.list()[0]!.hostId;
    const to = { user: 'ops', host: 'box2', port: 2200 };
    // Reconnected once while it was being dropped (a restore, a click): disconnected again, then written.
    close.mockImplementationOnce(async () => {
      open.add('a');
    });
    await service.editAddress(id, to, service.previewEdit(id, to).token);
    expect(close).toHaveBeenCalledTimes(2);
    expect(applyEdit).toHaveBeenCalledTimes(1);

    const h2 = twoOnBox();
    h2.open.add('a');
    h2.close.mockImplementation(async () => {
      h2.open.add('a');
    });
    const id2 = h2.service.list()[0]!.hostId;
    await expect(h2.service.editAddress(id2, to, h2.service.previewEdit(id2, to).token)).rejects.toThrow(/kept reconnecting/);
    expect(h2.applyEdit).not.toHaveBeenCalled();
  });

  it('an added host with no project: the edit changes its stored address; it cannot become another host', async () => {
    const { service, addresses } = harness([{ id: 'c', connection: remote('other', '/srv/c') }]);
    const added = service.add('GPU', { user: 'ops', host: 'gpu', port: 22, identityPath: '/k/gpu' });
    const to = { user: 'ops', host: 'gpu2', port: 2222 };
    const preview = service.previewEdit(added.hostId, to);
    expect(preview).toMatchObject({ projects: [], disconnects: [], outcome: 'new-identity', from: 'ops@gpu:22' });
    const result = await service.editAddress(added.hostId, to, preview.token);
    expect(addresses.get(added.hostId)).toEqual({ user: 'ops', host: 'gpu2', port: 2222, identityPath: '/k/gpu' });
    expect(result.host).toMatchObject({ hostId: added.hostId, address: 'ops@gpu2:2222', name: 'GPU' });
    // Its identity file stays, so pointing it at `other` with that key is a new identity; without one it would be
    // the host `other`, which an added host (an address of its own) cannot become.
    const plain = service.add(null, { user: 'ops', host: 'plain', port: 22 });
    expect(() => service.previewEdit(plain.hostId, { user: 'dev', host: 'other', port: 22 })).toThrow(/already the host other/);
  });
});

describe('Remove host (a host added by mistake)', () => {
  const lone = { user: 'ops', host: 'lone.example.com', port: 22 };

  it('removes a host added without a project: it leaves the list, nothing connects, and Add of the same address works', () => {
    const h = harness([{ id: 'r', connection: remote('box', '/srv/r') }]);
    const changed = vi.fn();
    h.service.onChanged(changed);
    const added = h.service.add('Lone', lone);
    expect(added.uses).toEqual({ windows: 0, orphanWindows: 0, pins: 0, notes: 0 });
    expect(added.added).toBe(true);
    // A host listed only through its projects is not one added here.
    expect(h.service.list().find((x) => x.hostId !== added.hostId)?.added).toBe(false);
    changed.mockClear();
    h.service.remove(added.hostId, 'ops@lone.example.com:22');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(h.service.list().map((x) => x.hostId)).not.toContain(added.hostId);
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.disconnect).not.toHaveBeenCalled();
    expect(h.projects).toHaveLength(1); // no project touched
    // A later Add of the same address is not "already a host": it comes back with its id and hue, unnamed.
    const again = h.service.add(null, lone);
    expect(again).toMatchObject({ hostId: added.hostId, hue: added.hue, name: 'lone.example.com', named: false });
  });

  it('refuses a host a project uses (even one also added in the dialog), before the store is asked', () => {
    const h = harness([{ id: 'r', connection: remote('box', '/srv/r') }]);
    const host = h.service.list()[0]!;
    expect(() => h.service.remove(host.hostId, host.address)).toThrow(/cannot be removed: 1 project uses it/);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('refuses a host a window record, a pin or a note names, and one that is connected', () => {
    const h = harness([]);
    const added = h.service.add(null, lone);
    h.uses.set(added.hostId, { windows: 2, orphanWindows: 0, pins: 0, notes: 0 });
    expect(h.service.list()[0]!.uses).toEqual({ windows: 2, orphanWindows: 0, pins: 0, notes: 0 });
    expect(() => h.service.remove(added.hostId, added.address)).toThrow(/2 windows remember it/);
    h.uses.set(added.hostId, { windows: 0, orphanWindows: 0, pins: 1, notes: 1 });
    expect(() => h.service.remove(added.hostId, added.address)).toThrow(/1 panel is pinned to it; 1 note is kept on it/);
    h.uses.set(added.hostId, { windows: 0, orphanWindows: 1, pins: 0, notes: 0 });
    expect(() => h.service.remove(added.hostId, added.address)).toThrow(
      /1 window record from a removed project names it; they cannot be cleared yet/,
    );
    h.uses.clear();
    h.emit(h.records[0]!.identityKey, { state: 'connected', since: 'now' } as ConnectionStatus);
    expect(() => h.service.remove(added.hostId, added.address)).toThrow(/it is connected/);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('refuses this computer, an unknown host, and an address other than the one listed (it changed since)', () => {
    const h = harness([{ id: 'l', connection: { kind: 'local', rootPath: '/a' } }]);
    const added = h.service.add(null, lone);
    expect(() => h.service.remove(LOCAL_HOST_ID, 'x')).toThrow(/this computer/);
    expect(() => h.service.remove('nope', 'x')).toThrow(/unknown host/);
    expect(() => h.service.remove(added.hostId, 'ops@elsewhere:22')).toThrow(HostEditChangedError);
    expect(() => h.service.remove(added.hostId, undefined)).toThrow(HostEditChangedError);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("the store's own check refuses a project added between the list and the write, and the host stays listed", () => {
    const h = harness([]);
    const added = h.service.add(null, lone);
    const { address } = added;
    // The service's check passed; a project on the host lands before the transaction (the store re-reads them).
    h.remove.mockImplementationOnce((write) => {
      h.projects.push({ id: 'late', connection: remote('lone.example.com', '/srv/late', { user: 'ops' }) });
      const record = h.records.find((r) => r.id === write.hostId)!;
      if (h.projects.some((p) => p.connection.kind === 'remote' && write.keyOf(p.connection) === record.identityKey)) {
        throw new Error('a project uses this host: it was not removed');
      }
    });
    expect(() => h.service.remove(added.hostId, address)).toThrow(/a project uses this host/);
    expect(h.addresses.has(added.hostId)).toBe(true);
    expect(h.service.list().find((x) => x.hostId === added.hostId)?.projectIds).toEqual(['late']);
  });
});

describe('windows on hosts other than their home (P4.5)', () => {
  function setup() {
    const projects: Array<{ id: string; connection: ConnectionSpec }> = [
      { id: 'a', connection: remote('box', '/srv/a') },
      { id: 'b', connection: remote('other', '/srv/b') },
    ];
    const windows: Array<{ hostId: string; projectId: string; address: HostAddress | null; directory: string }> = [];
    const attached = new Set<string>();
    const attach = vi.fn(async (projectId: string, hostId: string, _directory: string) => {
      attached.add(`${projectId}\0${hostId}`);
      h.open.add(`${projectId}\0${hostId}`);
      return `${projectId}\0${hostId}`;
    });
    const h = harness(projects, {
      windowUses: () => windows,
      attach,
      attachmentsOn: (hostId) => [...attached].filter((id) => id.endsWith(`\0${hostId}`)),
    });
    const boxId = h.service.list().find((x) => x.name === 'box')!.hostId;
    windows.push({ hostId: boxId, projectId: 'b', address: { user: 'dev', host: 'box', port: 22 }, directory: '/work/b' });
    return { ...h, projects, windows, attach, boxId };
  }

  it('a host lists the projects with windows on it apart from its own projects', () => {
    const { service, boxId } = setup();
    expect(service.list().find((x) => x.hostId === boxId)).toMatchObject({ projectIds: ['a'], windowProjectIds: ['b'] });
    expect(service.list().find((x) => x.name === 'other')).not.toHaveProperty('windowProjectIds');
  });

  it('removing the home project of a host leaves the host and the other project\'s window on it (T13)', () => {
    const { service, projects, boxId } = setup();
    projects.splice(0, 1);
    expect(service.list().find((x) => x.hostId === boxId)).toMatchObject({
      name: 'box',
      address: 'dev@box:22',
      projectIds: [],
      windowProjectIds: ['b'],
    });
  });

  it('Connect attaches every project with windows on the host and Disconnect lets go of them, reported by project', async () => {
    const { service, boxId, attach, connect, disconnect, projects } = setup();
    const result = await service.connect(boxId);
    expect(connect.mock.calls.map((c) => c[0])).toEqual(['a']);
    expect(attach).toHaveBeenCalledWith('b', boxId, '/work/b');
    expect(result).toEqual({ projectIds: ['a', 'b'], failures: [] });
    const down = await service.disconnect(boxId);
    expect(disconnect.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b\0' + boxId].sort());
    expect(down.projectIds.sort()).toEqual(['a', 'b']);
    // A host with only another project's windows connects through them.
    projects.splice(0, 1);
    await expect(service.connect(boxId)).resolves.toMatchObject({ projectIds: ['b'] });
  });
  it('an address edit disconnects and closes every attachment to the host too, listed in the confirmed preview', async () => {
    const { service, boxId, events, open } = setup();
    await service.connect(boxId);
    const to = { user: 'ops', host: 'box2', port: 22 };
    const preview = service.previewEdit(boxId, to);
    expect(preview.disconnects.sort()).toEqual(['a', 'b']); // projects only, never a scope id
    const result = await service.editAddress(boxId, to, preview.token);
    expect(events).toEqual(
      expect.arrayContaining(['disconnect:a', 'close:a', `disconnect:b\0${boxId}`, `close:b\0${boxId}`]),
    );
    expect(events.indexOf(`close:b\0${boxId}`)).toBeLessThan(events.indexOf('write'));
    expect(open.size).toBe(0);
    expect(result.disconnected.sort()).toEqual(['a', 'b']);
  });

  it('an attachment that opens DURING the disconnect rounds refuses the edit and is not closed unseen', async () => {
    const h = setup();
    await h.connect('a');
    const to = { user: 'ops', host: 'box2', port: 22 };
    const { token, disconnects } = h.service.previewEdit(h.boxId, to);
    expect(disconnects).toEqual(['a']);
    // Disconnecting a lets b's windows attach to the host meanwhile.
    h.disconnect.mockImplementationOnce(async (id: string) => {
      h.events.push(`disconnect:${id}`);
      h.open.delete(id);
      await h.attach('b', h.boxId, '/work/b');
    });
    await expect(h.service.editAddress(h.boxId, to, token)).rejects.toThrow(HostEditChangedError);
    expect(h.events).not.toContain(`close:b\0${h.boxId}`);
    expect(h.applyEdit).not.toHaveBeenCalled();
  });

  it('a host listed only for other projects\' windows refuses an address edit with the reason', () => {
    const { service, projects, boxId } = setup();
    projects.splice(0, 1); // a was the only project at home there
    expect(() => service.previewEdit(boxId, { user: 'ops', host: 'box2', port: 22 })).toThrow(
      /listed only for the windows of other projects/,
    );
  });

  it('an edit that joins another host closes the attachments on the old address too', async () => {
    const { service, boxId, events, connect } = setup();
    await service.connect(boxId);
    const to = { user: 'dev', host: 'other', port: 22 };
    const preview = service.previewEdit(boxId, to);
    expect(preview.outcome).toBe('joins-host');
    await service.editAddress(boxId, to, preview.token);
    expect(events).toContain(`close:b\0${boxId}`);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('an attachment that opened after the preview refuses the edit unseen', async () => {
    const { service, boxId, connect } = setup();
    await connect('a');
    const to = { user: 'ops', host: 'box2', port: 22 };
    const { token, disconnects } = service.previewEdit(boxId, to);
    expect(disconnects).toEqual(['a']);
    await service.connect(boxId); // b's attachment opens
    await expect(service.editAddress(boxId, to, token)).rejects.toThrow(HostEditChangedError);
  });
});
