/**
 * `windows:create`: the shape is checked at the boundary, an unknown project or host is refused (T19), the directory
 * must exist on the host, and an agent window, on the project folder's host or on another, answers to the consent
 * record of the presence it is on, as every start does (T26). A terminal is created by
 * main in the directory the host resolved, and the answer carries it; `connectOnly` and every refusal create nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import { createWindow, parseWindowCreate, type CreateWindowDeps } from './createWindow';
import * as gate from '../ipc/harnessTerminal';

const HOME = { hostId: 'h-home', root: '/srv/repo' };

function deps(over: Partial<CreateWindowDeps> = {}) {
  const d: CreateWindowDeps = {
    homeOf: vi.fn((id: string) => (id === 'p' ? HOME : null)),
    hostKnown: vi.fn((id: string) => ['local', 'h-home', 'h-other'].includes(id)),
    hostName: (id) => ({ local: 'This computer', 'h-home': 'home', 'h-other': 'other' })[id] ?? id,
    attach: vi.fn(async (projectId: string, hostId: string) => (hostId === HOME.hostId ? projectId : `${projectId}\0${hostId}`)),
    realDirectory: vi.fn(async (_scope: string, dir: string) => (dir.startsWith('/missing') ? null : dir.replace('/link', '/real'))),
    consentedRoot: vi.fn(async (_scope: string, _harness, dir: string) => dir),
    createTerminal: vi.fn(async (_scope: string, _dir: string) => ({ terminalId: 't1' })),
    harnessSpec: vi.fn(async (_scope: string, request: unknown) => request as never),
    ...over,
  };
  return d;
}

const terminal = (over: Record<string, unknown> = {}) => ({ projectId: 'p', hostId: 'h-other', kind: 'terminal', directory: '/work', ...over });

describe('windows:create', () => {
  it('a terminal on another host attaches the host and answers the scope and real directory', async () => {
    const d = deps();
    const r = await createWindow(d, terminal({ directory: '/link/work' }));
    expect(r).toEqual({ ok: true, kind: 'terminal', hostId: 'h-other', scopeId: 'p\0h-other', directory: '/real/work', terminalId: 't1' });
    expect(d.attach).toHaveBeenCalledWith('p', 'h-other', '/link/work');
  });

  it("a terminal at the home answers the project's own scope", async () => {
    const d = deps();
    expect(await createWindow(d, terminal({ hostId: 'h-home' }))).toMatchObject({ ok: true, scopeId: 'p', terminalId: 't1' });
  });

  it('main creates the terminal itself, in the directory the host resolved, and answers with it', async () => {
    const window = { id: 'w1', projectId: 'p', kind: 'terminal' as const, hostId: 'h-other', directory: '/real/work', backendRef: 't9', title: null, scopeId: 'p\0h-other' };
    const d = deps({ createTerminal: vi.fn(async () => ({ terminalId: 't9', window })) });
    const r = await createWindow(d, terminal({ directory: '/link/work' }));
    // The scope main attached and the REAL path, never the typed one.
    expect(d.createTerminal).toHaveBeenCalledTimes(1);
    expect(d.createTerminal).toHaveBeenCalledWith('p\0h-other', '/real/work');
    expect(r).toMatchObject({ ok: true, terminalId: 't9', window });
    // At the project's own folder's host there is no record: only the pane key.
    const home = await createWindow(deps(), terminal({ hostId: 'h-home' }));
    expect(home).toEqual({ ok: true, kind: 'terminal', hostId: 'h-home', scopeId: 'p', directory: '/work', terminalId: 't1' });
  });

  it('a create the host refuses is a typed failure with its reason, never an accepted window', async () => {
    const d = deps({ createTerminal: vi.fn(async () => Promise.reject(new Error('mux session already exists'))) });
    const r = await createWindow(d, terminal());
    expect(r).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('mux session already exists') });
    expect(r).toMatchObject({ message: expect.stringContaining('other') });
  });

  it('connectOnly attaches and checks the directory and makes no window; nothing is created for a refusal or an agent', async () => {
    const d = deps();
    const r = await createWindow(d, terminal({ connectOnly: true }));
    expect(r).toEqual({ ok: true, kind: 'terminal', hostId: 'h-other', scopeId: 'p\0h-other', directory: '/work' });
    expect(d.attach).toHaveBeenCalledTimes(1);
    await createWindow(d, terminal({ directory: '/missing' }));
    await createWindow(d, terminal({ hostId: 'h-never' }));
    await createWindow(d, { projectId: 'p', hostId: 'h-home', kind: 'agent', harness: 'claude', directory: '/a' });
    expect(d.createTerminal).not.toHaveBeenCalled();
    // Only a terminal request can connect without a window, and only with the literal true.
    expect(parseWindowCreate(terminal({ connectOnly: 'yes' }))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseWindowCreate({ ...terminal(), kind: 'agent', harness: 'claude', connectOnly: true })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseWindowCreate(terminal({ connectOnly: false }))).not.toHaveProperty('connectOnly');
  });

  it('an agent window on another host attaches that host and is checked against the consent record of THAT presence on the resolved path', async () => {
    const d = deps();
    const agent = { ...terminal({ directory: '/link/work' }), kind: 'agent', harness: 'claude' };
    expect(await createWindow(d, agent)).toEqual({ ok: true, kind: 'agent', hostId: 'h-other', scopeId: 'p\0h-other', directory: '/real/work' });
    expect(d.attach).toHaveBeenCalledWith('p', 'h-other', '/link/work');
    // The scope the consent is read for is the presence on that host (never the project folder's), and the path
    // is the one that host resolved.
    expect(d.consentedRoot).toHaveBeenCalledWith('p\0h-other', 'claude', '/real/work');
    // Nothing is created for an agent request: it is only checked.
    expect(d.createTerminal).not.toHaveBeenCalled();
    const refused = deps({
      consentedRoot: vi.fn(async () => Promise.reject(new Error(`${AGENT_CONSENT_REQUIRED}: Claude is not approved`))),
    });
    expect(await createWindow(refused, agent)).toMatchObject({ ok: false, reason: 'agent-consent-required' });
    // A host that does not connect refuses before the consent record is read.
    const down = deps({ attach: vi.fn(async () => Promise.reject(new Error('timed out'))) });
    expect(await createWindow(down, agent)).toMatchObject({ ok: false, reason: 'host-not-connected' });
    expect(down.consentedRoot).not.toHaveBeenCalled();
  });

  it('refuses an unknown project or host (T19)', async () => {
    const d = deps();
    expect(await createWindow(d, terminal({ projectId: 'gone' }))).toMatchObject({ ok: false, reason: 'unknown-project' });
    expect(await createWindow(d, terminal({ hostId: 'h-never' }))).toMatchObject({ ok: false, reason: 'unknown-host' });
    expect(d.attach).not.toHaveBeenCalled();
  });

  it('a host that does not connect and a directory that is not there are refused with a reason', async () => {
    const down = deps({ attach: vi.fn(async () => Promise.reject(new Error('timed out'))) });
    expect(await createWindow(down, terminal())).toMatchObject({ ok: false, reason: 'host-not-connected', message: expect.stringContaining('timed out') });
    expect(await createWindow(deps(), terminal({ directory: '/missing' }))).toMatchObject({ ok: false, reason: 'directory-missing' });
  });

  it('an agent window at home is checked against the consent record on the resolved path (T26)', async () => {
    const refused = deps({
      consentedRoot: vi.fn(async () => Promise.reject(new Error(`${AGENT_CONSENT_REQUIRED}: Claude is not approved`))),
    });
    const agent = { projectId: 'p', hostId: 'h-home', kind: 'agent', harness: 'claude', directory: '/link/a' };
    expect(await createWindow(refused, agent)).toMatchObject({ ok: false, reason: 'agent-consent-required' });
    expect(refused.consentedRoot).toHaveBeenCalledWith('p', 'claude', '/real/a');
    expect(await createWindow(deps(), agent)).toEqual({ ok: true, kind: 'agent', hostId: 'h-home', scopeId: 'p', directory: '/real/a' });
  });

  describe('a name-only project is located by its first window', () => {
    /** A store with name-only project `n`: `locate` gives it a home, `unlocate` takes it away again. */
    function nameOnlyRig(over: Partial<CreateWindowDeps> = {}) {
      const homes = new Map<string, { hostId: string; root: string }>([['p', HOME]]);
      const calls: string[] = [];
      const nameOnly = new Set(['n']);
      const d = deps({
        homeOf: vi.fn((id: string) => homes.get(id) ?? null),
        attach: vi.fn(async (projectId: string, hostId: string) => (hostId === homes.get(projectId)?.hostId ? projectId : `${projectId}\0${hostId}`)),
        nameOnly: {
          is: (id) => nameOnly.has(id),
          locate: (id, hostId, directory) => {
            calls.push(`locate ${id} ${hostId} ${directory}`);
            nameOnly.delete(id);
            homes.set(id, { hostId, root: directory });
          },
          unlocate: async (id) => {
            calls.push(`unlocate ${id}`);
            homes.delete(id);
            nameOnly.add(id);
          },
          located: (id) => calls.push(`located ${id}`),
        },
        ...over,
      });
      return { d, calls, homes };
    }

    it('a terminal places the project at that host and directory, as a window at its new home', async () => {
      const { d, calls } = nameOnlyRig();
      const r = await createWindow(d, terminal({ projectId: 'n', hostId: 'h-other', directory: '/link/w' }));
      expect(r).toEqual({ ok: true, kind: 'terminal', hostId: 'h-other', scopeId: 'n', directory: '/real/w', terminalId: 't1' });
      expect(d.attach).toHaveBeenCalledWith('n', 'h-other', '/link/w');
      expect(calls).toEqual(['locate n h-other /link/w', 'located n']);
    });

    it('an agent is a home window there too, and one waiting for approval keeps the project located', async () => {
      const ok = nameOnlyRig();
      expect(await createWindow(ok.d, { projectId: 'n', hostId: 'h-other', kind: 'agent', harness: 'claude', directory: '/a' })).toMatchObject({
        ok: true,
        scopeId: 'n',
      });
      const asks = nameOnlyRig({
        consentedRoot: vi.fn(async () => Promise.reject(new Error(`${AGENT_CONSENT_REQUIRED}: Claude is not approved`))),
      });
      expect(await createWindow(asks.d, { projectId: 'n', hostId: 'local', kind: 'agent', harness: 'claude', directory: '/a' })).toMatchObject({
        ok: false,
        reason: 'agent-consent-required',
      });
      expect(asks.calls).toEqual(['locate n local /a', 'located n']);
    });

    it('a refused first window makes the project name-only again', async () => {
      const missing = nameOnlyRig();
      expect(await createWindow(missing.d, terminal({ projectId: 'n', directory: '/missing' }))).toMatchObject({ ok: false, reason: 'directory-missing' });
      expect(missing.calls).toEqual(['locate n h-other /missing', 'unlocate n']);
      const down = nameOnlyRig({ attach: vi.fn(async () => Promise.reject(new Error('timed out'))) });
      expect(await createWindow(down.d, terminal({ projectId: 'n' }))).toMatchObject({ ok: false, reason: 'host-not-connected' });
      expect(down.calls).toEqual(['locate n h-other /work', 'unlocate n']);
      expect(down.homes.has('n')).toBe(false);
      // A terminal the host would not create leaves no placed project behind either.
      const refused = nameOnlyRig({ createTerminal: vi.fn(async () => Promise.reject(new Error('no daemon'))) });
      expect(await createWindow(refused.d, terminal({ projectId: 'n' }))).toMatchObject({ ok: false, reason: 'failed' });
      expect(refused.calls).toEqual(['locate n h-other /work', 'unlocate n']);
    });

    it('an unknown host or a failed placement changes nothing; without the name-only deps it is an unknown project', async () => {
      const { d, calls } = nameOnlyRig();
      expect(await createWindow(d, terminal({ projectId: 'n', hostId: 'h-never' }))).toMatchObject({ ok: false, reason: 'unknown-host' });
      expect(calls).toEqual([]);
      const broken = nameOnlyRig();
      broken.d.nameOnly!.locate = () => {
        throw new Error('disk full');
      };
      expect(await createWindow(broken.d, terminal({ projectId: 'n' }))).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('disk full') });
      expect(broken.d.attach).not.toHaveBeenCalled();
      expect(await createWindow(deps(), terminal({ projectId: 'n' }))).toMatchObject({ ok: false, reason: 'unknown-project' });
    });
  });

  describe('a harness terminal (Open in terminal)', () => {
    const harness = (over: Record<string, unknown> = {}) =>
      terminal({ hostId: 'h-home', directory: '/link/w', harnessTerminal: { harness: 'claude', resume: 'sess-1' }, ...over });

    it('is gated on the resolved directory before anything is created, and created with what the gate answered', async () => {
      const order: string[] = [];
      const d = deps({
        harnessSpec: vi.fn(async () => {
          order.push('gate');
          return { harness: 'claude' as const, cwd: '/approved/w', resume: 'sess-1' };
        }),
        createTerminal: vi.fn(async () => {
          order.push('create');
          return { terminalId: 't1' };
        }),
      });
      expect(await createWindow(d, harness())).toMatchObject({ ok: true, terminalId: 't1' });
      expect(d.harnessSpec).toHaveBeenCalledWith('p', { harness: 'claude', resume: 'sess-1', cwd: '/real/w' });
      expect(d.createTerminal).toHaveBeenCalledWith('p', '/approved/w', { harness: 'claude', cwd: '/approved/w', resume: 'sess-1' });
      expect(order).toEqual(['gate', 'create']);
    });

    it("the gate's refusal creates nothing and says why", async () => {
      const d = deps({ harnessSpec: vi.fn(async () => Promise.reject(new Error('this project cannot run a harness'))) });
      expect(await createWindow(d, harness())).toMatchObject({
        ok: false,
        reason: 'failed',
        message: expect.stringContaining('this project cannot run a harness'),
      });
      const unapproved = deps({ harnessSpec: vi.fn(async () => Promise.reject(new Error(`${AGENT_CONSENT_REQUIRED}: not approved`))) });
      expect(await createWindow(unapproved, harness())).toMatchObject({
        ok: false,
        reason: 'agent-consent-required',
        message: expect.stringContaining(AGENT_CONSENT_REQUIRED),
      });
      expect(d.createTerminal).not.toHaveBeenCalled();
      expect(unapproved.createTerminal).not.toHaveBeenCalled();
    });

    it('a plain terminal asks no gate', async () => {
      const d = deps();
      await createWindow(d, terminal());
      expect(d.harnessSpec).not.toHaveBeenCalled();
    });

    it('only a terminal request that makes a window takes one', () => {
      const session = { harness: 'claude' };
      for (const raw of [
        { ...terminal(), kind: 'agent', harness: 'claude', harnessTerminal: session },
        terminal({ harnessTerminal: session, connectOnly: true }),
        terminal({ harnessTerminal: 'claude' }),
        terminal({ harnessTerminal: null }),
      ]) {
        expect(parseWindowCreate(raw), JSON.stringify(raw)).toMatchObject({ ok: false, reason: 'invalid' });
      }
    });
  });

  it('checks the shape at the boundary', () => {
    const bad: unknown[] = [
      null,
      'x',
      terminal({ projectId: '' }),
      terminal({ hostId: 'a\0b' }),
      terminal({ kind: 'shell' }),
      terminal({ directory: 'relative' }),
      terminal({ directory: 'C:/work' }),
      terminal({ directory: 'C:\\work' }),
      terminal({ directory: `/${'x'.repeat(5000)}` }),
      terminal({ harness: 'claude' }),
      terminal({ resume: 'abcdefgh' }),
      { ...terminal(), kind: 'agent' },
      { ...terminal(), kind: 'agent', harness: 'bash' },
      { ...terminal(), kind: 'agent', harness: 'codex', resume: '../../etc' },
    ];
    for (const raw of bad) expect(parseWindowCreate(raw), JSON.stringify(raw)).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseWindowCreate({ ...terminal(), kind: 'agent', harness: 'codex', resume: 'abc-DEF_123' })).toMatchObject({ resume: 'abc-DEF_123' });
  });
});

describe('windows:create and grok', () => {
  // GT7: a grok agent window answers to the same gate as every harness's (the approval, for grok, on that host).
  it('a grok agent window needs grok’s approval of the real path, like any agent window (GT7)', async () => {
    const d = deps();
    expect(await createWindow(d, { projectId: 'p', hostId: 'h-home', kind: 'agent', harness: 'grok', directory: '/link/a' })).toEqual({
      ok: true,
      kind: 'agent',
      hostId: 'h-home',
      scopeId: 'p',
      directory: '/real/a',
    });
    expect(d.consentedRoot).toHaveBeenCalledWith('p', 'grok', '/real/a');
    const refusing = deps({
      consentedRoot: vi.fn(async () => Promise.reject(new Error(`${AGENT_CONSENT_REQUIRED}: Grok is not approved`))),
    });
    expect(await createWindow(refusing, { projectId: 'p', hostId: 'h-home', kind: 'agent', harness: 'grok', directory: '/link/a' })).toMatchObject({
      ok: false,
      reason: 'agent-consent-required',
    });
  });

  // The gate claims an earlier grok session for this open; the claim ends with the create, whichever way it went.
  it.each(['made', 'refused'])('releases the claim on the session when the window is %s', async (outcome) => {
    const released = vi.spyOn(gate, 'releaseHarnessSpec');
    const spec = { harness: 'grok' as const, cwd: '/real', exe: '/x/grok', resume: 'id' };
    const d = deps({
      harnessSpec: vi.fn(async () => spec),
      createTerminal: vi.fn(async () => {
        expect(released).not.toHaveBeenCalled();
        if (outcome === 'refused') throw new Error('no');
        return { terminalId: 't1' };
      }),
    });
    await createWindow(d, terminal({ harnessTerminal: { harness: 'grok' } }));
    expect(released).toHaveBeenCalledExactlyOnceWith(spec);
    // The folder handed on is the spec's real path, never the request's (T28).
    expect(d.createTerminal).toHaveBeenCalledWith('p\0h-other', '/real', spec);
    released.mockRestore();
  });
});
