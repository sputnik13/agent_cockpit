/**
 * `activeOrRestore`: the cold-start restore of the persisted active project, and the attach of the hosts its windows
 * are recorded on that goes with it (started once per restore, never awaited, never failing the restore).
 */
import { describe, expect, it, vi } from 'vitest';
import { activeOrRestore, type ActiveRestoreDeps } from './activeRestore';

function harness(over: Partial<ActiveRestoreDeps> = {}) {
  let active: string | null = null;
  const activate = vi.fn(async (id: string) => {
    active = id;
    return {} as never;
  });
  const sessions = { activeProjectId: () => active, activate, touch: vi.fn() };
  const attachWindowHosts = vi.fn();
  const warn = vi.fn();
  const deps: ActiveRestoreDeps = { sessions, persisted: () => 'p', exists: () => true, attachWindowHosts, warn, ...over };
  return { deps, sessions, activate, attachWindowHosts, warn, setActive: (id: string | null) => (active = id) };
}

describe('activeOrRestore', () => {
  it('restores the persisted project and starts the attach of its windows’ hosts, once', async () => {
    const t = harness();
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
    expect(t.activate).toHaveBeenCalledWith('p');
    expect(t.sessions.touch).toHaveBeenCalledWith('p');
    expect(t.attachWindowHosts.mock.calls).toEqual([['p']]);
    // The project is live now: a later read restores nothing and attaches nothing.
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
    expect(t.activate).toHaveBeenCalledTimes(1);
    expect(t.attachWindowHosts).toHaveBeenCalledTimes(1);
  });

  it('a project that is already active is answered as it is: nothing is attached here (its switch did that)', async () => {
    const t = harness();
    t.setActive('q');
    await expect(activeOrRestore(t.deps)).resolves.toBe('q');
    expect(t.activate).not.toHaveBeenCalled();
    expect(t.attachWindowHosts).not.toHaveBeenCalled();
  });

  it('nothing persisted, or a project that is gone, restores and attaches nothing', async () => {
    const none = harness({ persisted: () => null });
    await expect(activeOrRestore(none.deps)).resolves.toBeNull();
    const gone = harness({ exists: () => false });
    await expect(activeOrRestore(gone.deps)).resolves.toBeNull();
    for (const t of [none, gone]) {
      expect(t.activate).not.toHaveBeenCalled();
      expect(t.attachWindowHosts).not.toHaveBeenCalled();
    }
  });

  it('a restore that failed leaves nothing active and attaches nothing', async () => {
    const t = harness();
    t.activate.mockRejectedValueOnce(new Error('host-a does not answer'));
    await expect(activeOrRestore(t.deps)).resolves.toBeNull();
    expect(t.attachWindowHosts).not.toHaveBeenCalled();
    expect(t.sessions.touch).not.toHaveBeenCalled();
    // The next read tries again, and attaches then.
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
    expect(t.attachWindowHosts.mock.calls).toEqual([['p']]);
  });

  it('an attach that throws is reported and the restore stands', async () => {
    const t = harness();
    const err = new Error('the store is busy');
    t.attachWindowHosts.mockImplementation(() => {
      throw err;
    });
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
    expect(t.warn.mock.calls).toEqual([['p', err]]);
  });

  it('works with no attach wired (an older seam)', async () => {
    const t = harness({ attachWindowHosts: undefined, warn: undefined });
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
  });

  it('overlapping restores start ONE attach, by the first that made the project active; a later restore starts its own', async () => {
    const t = harness();
    let release!: () => void;
    // The first restore waits for the connect; a second one is handed the connecting session at once.
    t.activate.mockImplementationOnce(
      (id: string) =>
        new Promise((resolve) => {
          release = () => {
            t.setActive(id);
            resolve({} as never);
          };
        }),
    );
    t.activate.mockImplementationOnce(async () => ({}) as never); // answered early; the project not yet read as live
    const first = activeOrRestore(t.deps);
    const second = activeOrRestore(t.deps);
    await expect(second).resolves.toBe('p');
    expect(t.attachWindowHosts).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toBe('p');
    expect(t.attachWindowHosts).toHaveBeenCalledTimes(1);
    // The session was closed since (nothing active): the next restore is a new one.
    t.setActive(null);
    await expect(activeOrRestore(t.deps)).resolves.toBe('p');
    expect(t.attachWindowHosts).toHaveBeenCalledTimes(2);
  });
});
