/**
 * The hosts a project's records name besides its folder's (`recordedHostsOf`) and their background attach
 * (`attachRecordedHosts`): the one derivation behind `nav:set`, `projects:activate` and the cold-start restore.
 */
import { describe, expect, it, vi } from 'vitest';
import { attachRecordedHosts, recordedHostsOf, type AttachRecordedHostsDeps, type RecordedHostSources } from './recordedHosts';

const HOME = { hostId: 'host-a', root: '/repo/p' };

function sources(over: Partial<RecordedHostSources> = {}): RecordedHostSources {
  return { home: () => HOME, terminalRecords: () => [], pin: () => null, agentWindows: () => [], ...over };
}

describe('recordedHostsOf', () => {
  it('names each other host once, seeded by the first record: terminal windows, then the pin, then agent windows', () => {
    const hosts = recordedHostsOf(
      sources({
        terminalRecords: () => [
          { hostId: 'host-b', directory: '/work/a', closedAt: null },
          { hostId: 'host-b', directory: '/work/b', closedAt: null },
          { hostId: 'host-a', directory: '/repo/p/sub', closedAt: null }, // the project folder's host
        ],
        pin: () => ({ hostId: 'host-c', root: '/pin' }),
        agentWindows: () => [
          { hostId: 'host-c', directory: '/srv/agent' }, // the pin already asked for this host
          { hostId: 'host-d', directory: '/srv/d' },
          { hostId: 'host-a', directory: '/repo/p' },
        ],
      }),
      'p',
    );
    expect([...hosts]).toEqual([
      ['host-b', '/work/a'],
      ['host-c', '/pin'],
      ['host-d', '/srv/d'],
    ]);
  });

  it('a record the user closed names no host', () => {
    const hosts = recordedHostsOf(
      sources({
        terminalRecords: () => [
          { hostId: 'host-b', directory: '/work/a', closedAt: '2026-12-22T10:00:00Z' },
          { hostId: 'host-c', directory: '/work/c', closedAt: '2026-12-22T10:00:00Z' },
          { hostId: 'host-c', directory: '/work/d', closedAt: null },
        ],
      }),
      'p',
    );
    expect([...hosts]).toEqual([['host-c', '/work/d']]);
  });

  it('asks every source for the project named, and the pin with the project folder’s location', () => {
    const s = {
      home: vi.fn(() => HOME),
      terminalRecords: vi.fn(() => []),
      pin: vi.fn(() => null),
      agentWindows: vi.fn(() => []),
    };
    expect(recordedHostsOf(s, 'p').size).toBe(0);
    expect(s.home).toHaveBeenCalledWith('p');
    expect(s.terminalRecords).toHaveBeenCalledWith('p');
    expect(s.pin).toHaveBeenCalledWith('p', HOME);
    expect(s.agentWindows).toHaveBeenCalledWith('p');
  });

  it('a project with no folder attaches no agent window’s host (nothing says which host is another)', () => {
    const hosts = recordedHostsOf(sources({ home: () => null, agentWindows: () => [{ hostId: 'host-b', directory: '/srv' }] }), 'p');
    expect(hosts.size).toBe(0);
  });
});

describe('attachRecordedHosts', () => {
  function deps(over: Partial<AttachRecordedHostsDeps> = {}): AttachRecordedHostsDeps & { attach: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
    return {
      ...sources({
        terminalRecords: () => [
          { hostId: 'host-b', directory: '/work/a', closedAt: null },
          { hostId: 'host-c', directory: '/work/c', closedAt: null },
        ],
      }),
      attach: vi.fn(async () => 'scope'),
      warn: vi.fn(),
      ...over,
    } as never;
  }

  it('starts every attach and returns at once, whatever a host does', async () => {
    const d = deps({ attach: vi.fn(() => new Promise<never>(() => undefined)) });
    expect(attachRecordedHosts(d, 'p')).toBeUndefined();
    expect(d.attach.mock.calls).toEqual([
      ['p', 'host-b', '/work/a'],
      ['p', 'host-c', '/work/c'],
    ]);
    expect(d.warn).not.toHaveBeenCalled();
  });

  it('a host that does not connect is reported with its project and host, and holds back no other host', async () => {
    const err = new Error('host-b does not answer');
    const d = deps({ attach: vi.fn(async (_p: string, hostId: string) => (hostId === 'host-b' ? Promise.reject(err) : 'scope')) });
    attachRecordedHosts(d, 'p');
    expect(d.attach).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(d.warn.mock.calls).toEqual([['p', 'host-b', err]]));
  });

  it('a project with no record on another host attaches nothing', () => {
    const d = deps({ terminalRecords: () => [{ hostId: 'host-a', directory: '/repo/p', closedAt: null }] });
    attachRecordedHosts(d, 'p');
    expect(d.attach).not.toHaveBeenCalled();
  });

  it('records that cannot be read throw before anything is attached', () => {
    const d = deps({
      agentWindows: () => {
        throw new Error('the store is busy');
      },
    });
    expect(() => attachRecordedHosts(d, 'p')).toThrow('the store is busy');
    expect(d.attach).not.toHaveBeenCalled();
  });
});
