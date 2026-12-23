/**
 * Terminal scopes in the SessionManager (step 4, P4.5): a project's attachment to a host other than its home is a
 * session of its own, keyed by its scope id, built with the REAL project id, never listed as a project, never made
 * active, and torn down on its own edges without touching the home session (and vice versa).
 */
import { describe, expect, it, vi } from 'vitest';
import { FakeProvider } from '@shared/providers/fakeProvider';
import { terminalScopeId } from '@shared/hostProject/scope';
import type { ConnectionSpec, ConnectionStatus } from './types';
import { ProviderRegistry } from './registry';
import { ScopeNotAProjectError, SessionManager } from './sessionManager';

const HOME: ConnectionSpec = { kind: 'remote', user: 'me', host: 'home.example', port: 22, remotePath: '/srv/repo' };
const HOME_HOST = 'h-home';
const OTHER_HOST = 'h-other';

function setup(opts: { scopeSpec?: boolean } = {}) {
  const created: Array<{ projectId: string; spec: ConnectionSpec; provider: FakeProvider; attachment?: boolean }> = [];
  /** When set, the next provider's connect waits for `gate.open()`. */
  const gate: { hold: boolean; open: (() => void) | null } = { hold: false, open: null };
  let otherHost = 'other.example';
  const registry = new ProviderRegistry();
  let nextFailure: Error | null = null;
  const failNext = (err: Error): void => {
    nextFailure = err;
  };
  for (const kind of ['local', 'remote'] as const) {
    registry.register(kind, ({ projectId, spec, attachment }) => {
      const provider = new FakeProvider(projectId, kind);
      provider.failNextConnect = nextFailure;
      nextFailure = null;
      if (gate.hold) {
        gate.hold = false;
        const connect = provider.connect.bind(provider);
        provider.connect = () =>
          new Promise<void>((resolve, reject) => {
            gate.open = () => void connect().then(resolve, reject);
          });
      }
      created.push({ projectId, spec, provider, ...(attachment !== undefined ? { attachment } : {}) });
      return provider;
    });
  }
  const statuses: Array<{ id: string; state: ConnectionStatus['state'] }> = [];
  const callbackStart = vi.fn(async () => undefined);
  const callbackStop = vi.fn(async () => undefined);
  const persistActive = vi.fn();
  const scopeSpec = vi.fn((_projectId: string, hostId: string, directory: string): ConnectionSpec | null =>
    hostId === 'local' ? { kind: 'local', rootPath: directory } : hostId === OTHER_HOST
      ? { kind: 'remote', user: 'me', host: otherHost, port: 22, remotePath: directory }
      : null,
  );
  const sm = new SessionManager(registry, {
    loadSpec: (id) => (id === 'p' || id === 'q' ? HOME : null),
    persistActive,
    homeLocation: (_id, spec) => ({ hostId: HOME_HOST, root: spec.kind === 'remote' ? spec.remotePath : spec.rootPath }),
    onStatus: (id, status) => statuses.push({ id, state: status.state }),
    callback: { start: callbackStart, stop: callbackStop },
    ...(opts.scopeSpec === false ? {} : { scopeSpec }),
  });
  const providerOf = (id: string) => sm.get(id) as FakeProvider | undefined;
  const setOtherHost = (host: string): void => {
    otherHost = host;
  };
  return {
    sm,
    created,
    statuses,
    callbackStart,
    callbackStop,
    persistActive,
    scopeSpec,
    providerOf,
    failNext,
    gate,
    setOtherHost,
  };
}

const scopeOn = (projectId: string, hostId: string) => terminalScopeId(projectId, hostId, HOME_HOST);

describe('SessionManager terminal scopes (P4.5)', () => {
  it('attaching to another host builds a session with the REAL project id and the host\'s spec, under the scope id', async () => {
    const { sm, created, scopeSpec } = setup();
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    expect(id).toBe(scopeOn('p', OTHER_HOST));
    expect(scopeSpec).toHaveBeenCalledWith('p', OTHER_HOST, '/work/p');
    expect(created).toHaveLength(1);
    expect(created[0]!.projectId).toBe('p');
    expect(created[0]!.spec).toMatchObject({ host: 'other.example', remotePath: '/work/p' });
    expect(sm.get(id)?.status().state).toBe('connected');
    expect(sm.scopeOf(sm.get(id)!)).toBe(id);
    expect(sm.attachmentSpec(id)).toMatchObject({ remotePath: '/work/p' });
  });

  it('an attachment is never a project: not in listOpen, not activatable, not the active project', async () => {
    const { sm, persistActive } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    expect(sm.listOpen()).toEqual(['p']);
    expect(sm.listScopes()).toEqual(['p', id]);
    expect(sm.attachmentsOf('p')).toEqual([id]);
    await expect(sm.activate(id)).rejects.toBeInstanceOf(ScopeNotAProjectError);
    expect(() => sm.navigate(id)).toThrow(ScopeNotAProjectError);
    expect(sm.activeProjectId()).toBe('p');
    expect(persistActive).toHaveBeenCalledTimes(1);
    expect(persistActive).toHaveBeenCalledWith('p');
  });

  it('attaching to the home host is the project\'s own session (no second session)', async () => {
    const { sm, created, scopeSpec } = setup();
    expect(await sm.attach('p', HOME_HOST, '/elsewhere')).toBe('p');
    expect(created).toHaveLength(1);
    expect(created[0]!.spec).toBe(HOME);
    expect(scopeSpec).not.toHaveBeenCalled();
  });

  it('an existing attachment keeps the spec it was made with; the directory only seeds a new one', async () => {
    const { sm, created } = setup();
    const id = await sm.attach('p', OTHER_HOST, '/first');
    await sm.attach('p', OTHER_HOST, '/second');
    expect(created).toHaveLength(1);
    expect(sm.attachmentSpec(id)).toMatchObject({ remotePath: '/first' });
  });

  it('a host with no address refuses, and a failed connect caches nothing', async () => {
    const { sm, created, failNext } = setup();
    await expect(sm.attach('p', 'h-unknown', '/x')).rejects.toThrow(/no address/);
    expect(sm.listScopes()).toEqual([]);
    const noSpec = setup({ scopeSpec: false });
    await expect(noSpec.sm.attach('p', OTHER_HOST, '/x')).rejects.toThrow(/no address/);
    failNext(new Error('host down'));
    await expect(sm.attach('p', OTHER_HOST, '/x')).rejects.toThrow('host down');
    const id = scopeOn('p', OTHER_HOST);
    expect(sm.get(id)).toBeUndefined();
    expect(sm.attachmentSpec(id)).toBeUndefined();
    // The next attach builds a fresh session, with the directory it now names.
    await expect(sm.attach('p', OTHER_HOST, '/y')).resolves.toBe(id);
    expect(created).toHaveLength(2);
    expect(sm.attachmentSpec(id)).toMatchObject({ remotePath: '/y' });
  });

  it('an attachment\'s status is reported under its scope id and its teardown never touches the home session', async () => {
    const { sm, statuses, providerOf } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    expect(statuses.filter((s) => s.id === id).map((s) => s.state)).toContain('connected');
    statuses.length = 0;
    await sm.disconnect(id);
    expect(statuses).toEqual([{ id, state: 'disconnected' }]);
    expect(providerOf('p')?.status().state).toBe('connected');
    expect(sm.watchSubCount()).toBe(1); // the home's watch stays
  });

  it('the home going down leaves the attachment connected (a host going down affects only its windows)', async () => {
    const { sm, providerOf } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    await sm.disconnect('p');
    expect(providerOf(id)?.status().state).toBe('connected');
    await sm.close('p');
    expect(sm.get(id)).toBeDefined();
    expect(sm.listScopes()).toEqual([id]);
  });

  it('an attachment holds no home location (no watch) and starts no local callback socket', async () => {
    const { sm, callbackStart, callbackStop } = setup();
    const id = await sm.attach('p', 'local', '/tmp/p');
    expect(sm.watchSubCount()).toBe(0);
    expect(callbackStart).not.toHaveBeenCalled();
    await sm.close(id);
    expect(callbackStop).not.toHaveBeenCalled();
  });

  it('eviction of an attachment is announced under its scope id; closeAttachments closes only attachments', async () => {
    const { sm } = setup();
    const evicted: string[] = [];
    sm.onEviction((id) => evicted.push(id));
    await sm.activate('p');
    const a = await sm.attach('p', OTHER_HOST, '/w');
    const b = await sm.attach('p', 'local', '/w');
    const q = await sm.attach('q', OTHER_HOST, '/w');
    await sm.closeAttachments('p');
    expect(evicted.sort()).toEqual([a, b].sort());
    expect(sm.listScopes().sort()).toEqual(['p', q].sort());
  });

  it('a panel location on the attachment\'s host is held through the attachment and ends on its edge, not the home\'s', async () => {
    const { sm } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    const shown = { hostId: OTHER_HOST, root: '/work/p' };
    await sm.holdPanelLocation('p', shown);
    expect(sm.heldPanelLocation('p')).toEqual(shown);
    expect(sm.watchSubCount()).toBe(2);
    await sm.disconnect('p'); // the home goes down: the other host's panels keep their watch
    expect(sm.heldPanelLocation('p')).toEqual(shown);
    await sm.disconnect(id);
    expect(sm.heldPanelLocation('p')).toBeUndefined();
    expect(sm.watchSubCount()).toBe(0);
  });

  it('navigate makes the project active at once and opens it in the background; a connected one is not reconnected', async () => {
    const { sm, persistActive, providerOf } = setup();
    const opening = sm.navigate('p');
    expect(sm.activeProjectId()).toBe('p'); // before the connect settles
    expect(persistActive).toHaveBeenCalledWith('p');
    await opening;
    const provider = providerOf('p')!;
    expect(provider.connectAttempts).toBe(1);
    await sm.navigate('p');
    expect(provider.connectAttempts).toBe(1);
  });

  it('an attachment is built as one (no callback hooks), a home session is not', async () => {
    const { sm, created } = setup();
    await sm.activate('p');
    await sm.attach('p', OTHER_HOST, '/w');
    await sm.attach('p', 'local', '/w');
    expect(created.map((c) => c.attachment)).toEqual([undefined, true, true]);
  });

  it('attach waits for a connect already in flight, and refuses a session that did not connect', async () => {
    const { sm, gate, created } = setup();
    gate.hold = true;
    const first = sm.attach('p', OTHER_HOST, '/w');
    await vi.waitFor(() => expect(gate.open).not.toBeNull());
    let secondDone = false;
    const second = sm.attach('p', OTHER_HOST, '/w').then((id) => {
      secondDone = true;
      return id;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(secondDone).toBe(false); // the session exists, but is still connecting
    gate.open!();
    await expect(second).resolves.toBe(scopeOn('p', OTHER_HOST));
    await expect(first).resolves.toBe(scopeOn('p', OTHER_HOST));
    expect(created).toHaveLength(1);
    // A connect in flight that fails fails every attach waiting for it.
    const other = setup();
    other.gate.hold = true;
    const a = other.sm.attach('q', OTHER_HOST, '/w');
    await vi.waitFor(() => expect(other.gate.open).not.toBeNull());
    other.created[0]!.provider.failNextConnect = new Error('host down');
    const b = other.sm.attach('q', OTHER_HOST, '/w');
    await new Promise((r) => setTimeout(r, 5)); // b is waiting on the connect in flight
    other.gate.open!();
    await expect(a).rejects.toThrow('host down');
    await expect(b).rejects.toThrow('host down');
  });

  it('attach throws when the session is not connected afterwards', async () => {
    const { sm, providerOf } = setup();
    const id = await sm.attach('p', OTHER_HOST, '/w');
    // A session reporting connecting (no connect of ours in flight) is not taken as attached.
    const provider = providerOf(id)!;
    (provider as unknown as { statusValue: ConnectionStatus }).statusValue = { state: 'reconnecting', since: '' };
    await expect(sm.attach('p', OTHER_HOST, '/w')).rejects.toThrow(/p on host h-other is reconnecting, not connected/);
  });

  it('an attachment rebuilt after it dropped resolves the host address again (an address edit is used)', async () => {
    const { sm, created, setOtherHost } = setup();
    const id = await sm.attach('p', OTHER_HOST, '/first');
    setOtherHost('moved.example');
    await sm.disconnect(id);
    expect(sm.attachmentSpec(id)).toMatchObject({ host: 'other.example' }); // still the live provider's
    await sm.attach('p', OTHER_HOST, '/second');
    expect(created).toHaveLength(2);
    expect(created[1]!.spec).toMatchObject({ host: 'moved.example', remotePath: '/first' });
    expect(sm.attachmentSpec(id)).toMatchObject({ host: 'moved.example' });
    // A closed attachment forgets its directory too.
    await sm.close(id);
    expect(sm.attachmentSpec(id)).toBeUndefined();
    await sm.attach('p', OTHER_HOST, '/third');
    expect(created[2]!.spec).toMatchObject({ remotePath: '/third' });
  });

  it('a panel location held through an attachment is released when the attachment is closed (eviction)', async () => {
    const { sm } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    const shown = { hostId: OTHER_HOST, root: '/work/p' };
    await sm.holdPanelLocation('p', shown);
    expect(sm.watchSubCount()).toBe(2);
    await sm.close(id); // no status edge reaches the manager: close unwires first
    expect(sm.heldPanelLocation('p')).toBeUndefined();
    await vi.waitFor(() => expect(sm.watchSubCount()).toBe(1));
  });

  it('a panel location is not held through an attachment that is cached but not connected', async () => {
    const { sm } = setup();
    await sm.activate('p');
    const id = await sm.attach('p', OTHER_HOST, '/work/p');
    await sm.disconnect(id);
    expect(sm.get(id)).toBeDefined();
    await sm.holdPanelLocation('p', { hostId: OTHER_HOST, root: '/work/p' });
    expect(sm.heldPanelLocation('p')).toBeUndefined();
    expect(sm.watchSubCount()).toBe(1);
  });

  it('attach at the HOME host waits for the navigation connect in flight (windows:create at home racing nav:set)', async () => {
    const { sm, gate, created } = setup();
    gate.hold = true;
    const navigating = sm.navigate('p');
    await vi.waitFor(() => expect(gate.open).not.toBeNull());
    let done = false;
    const attaching = sm.attach('p', HOME_HOST, '/srv/repo').then((id) => {
      done = true;
      return id;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    gate.open!();
    await expect(attaching).resolves.toBe('p');
    await navigating;
    expect(created).toHaveLength(1); // never evicted and rebuilt from under the navigation
  });

  it('attach at the home host refuses a home session that is not connected', async () => {
    const { sm, providerOf } = setup();
    await sm.activate('p');
    (providerOf('p') as unknown as { statusValue: ConnectionStatus }).statusValue = { state: 'reconnecting', since: '' };
    await expect(sm.attach('p', HOME_HOST, '/srv/repo')).rejects.toThrow(/p is reconnecting, not connected/);
  });

  it('an attach waiting on a connect that never settles is rejected when the session is closed', async () => {
    const { sm, gate } = setup();
    gate.hold = true;
    const first = sm.attach('p', OTHER_HOST, '/w');
    await vi.waitFor(() => expect(gate.open).not.toBeNull());
    const second = sm.attach('p', OTHER_HOST, '/w');
    await new Promise((r) => setTimeout(r, 5));
    await sm.close(scopeOn('p', OTHER_HOST));
    await expect(second).rejects.toThrow(/p on host h-other was closed while it connected/);
    // The attach that opened the session is not left waiting either.
    await expect(first).rejects.toThrow(/p on host h-other was closed while it connected/);
    // closeAll rejects waiters too.
    const other = setup();
    other.gate.hold = true;
    void other.sm.attach('q', OTHER_HOST, '/w').catch(() => undefined);
    await vi.waitFor(() => expect(other.gate.open).not.toBeNull());
    const waiting = other.sm.attach('q', OTHER_HOST, '/w');
    await new Promise((r) => setTimeout(r, 5));
    await other.sm.closeAll();
    await expect(waiting).rejects.toThrow(/was closed while it connected/);
  });
});
