/**
 * `windows:create` (P4.5): the shape is checked at the boundary, a second tmux host and an agent off its home are
 * refused before anything connects (T18), an unknown project or host is refused (T19), the directory must exist on
 * the host, and an agent window answers to the same consent record as every start (T26).
 */
import { describe, expect, it, vi } from 'vitest';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import type { TerminalBackend } from '@shared/settings';
import { createWindow, parseWindowCreate, type CreateWindowDeps } from './createWindow';

const HOME = { hostId: 'h-home', root: '/srv/repo' };

function deps(over: Partial<CreateWindowDeps> = {}, backend: TerminalBackend = 'cockpit-mux') {
  const d: CreateWindowDeps = {
    homeOf: vi.fn((id: string) => (id === 'p' ? HOME : null)),
    hostKnown: vi.fn((id: string) => ['local', 'h-home', 'h-other'].includes(id)),
    hostName: (id) => ({ local: 'This computer', 'h-home': 'home', 'h-other': 'other' })[id] ?? id,
    backend: () => backend,
    attach: vi.fn(async (projectId: string, hostId: string) => (hostId === HOME.hostId ? projectId : `${projectId}\0${hostId}`)),
    realDirectory: vi.fn(async (_scope: string, dir: string) => (dir.startsWith('/missing') ? null : dir.replace('/link', '/real'))),
    consentedRoot: vi.fn(async (_scope: string, _harness, dir: string) => dir),
    ...over,
  };
  return d;
}

const terminal = (over: Record<string, unknown> = {}) => ({ projectId: 'p', hostId: 'h-other', kind: 'terminal', directory: '/work', ...over });

describe('windows:create', () => {
  it('a terminal on another host under Cockpit mux attaches the host and answers the scope and real directory', async () => {
    const d = deps();
    const r = await createWindow(d, terminal({ directory: '/link/work' }));
    expect(r).toEqual({ ok: true, kind: 'terminal', hostId: 'h-other', scopeId: 'p\0h-other', directory: '/real/work' });
    expect(d.attach).toHaveBeenCalledWith('p', 'h-other', '/link/work');
  });

  it('refuses a terminal on a second host under tmux before anything connects (T18)', async () => {
    for (const backend of ['control-mode', 'session-per-tab'] as const) {
      const d = deps({}, backend);
      const r = await createWindow(d, terminal());
      expect(r).toMatchObject({ ok: false, reason: 'second-tmux-host' });
      expect(d.attach).not.toHaveBeenCalled();
      // At the home it is the project's own tmux session: allowed.
      expect(await createWindow(d, terminal({ hostId: 'h-home' }))).toMatchObject({ ok: true, scopeId: 'p' });
    }
  });

  it('refuses an agent window off its home before anything connects', async () => {
    const d = deps();
    const r = await createWindow(d, { ...terminal(), kind: 'agent', harness: 'claude' });
    expect(r).toMatchObject({ ok: false, reason: 'agent-other-host' });
    expect(d.attach).not.toHaveBeenCalled();
    expect(d.consentedRoot).not.toHaveBeenCalled();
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

  it('checks the shape at the boundary', () => {
    const bad: unknown[] = [
      null,
      'x',
      terminal({ projectId: '' }),
      terminal({ hostId: 'a\0b' }),
      terminal({ kind: 'shell' }),
      terminal({ directory: 'relative' }),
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
