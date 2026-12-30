// @vitest-environment node
/**
 * The gate in front of a harness terminal pane on a remote host (T19): the approval is the one recorded for that
 * host, the executable is the one found there, a remote provider with no host checks is refused, and a window on
 * this computer is built exactly as before.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import {
  HARNESS_HOST_UNCHECKED,
  guardHarnessSpec,
  resumeHarnessGuarded,
  type HarnessHost,
} from './harnessTerminal';

const ID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-remote-term-')));
const local = join(root, 'proj');
mkdirSync(local);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PREFIX = 'remote:u@h:22:';
const store = (entries: string[]) => ({
  load: () => ({ agentConsent: { claude: entries, codex: entries, pi: entries, agy: [], grok: entries } }) as unknown as AppSettings,
  save: () => {
    throw new Error('the gate never writes consent');
  },
});
const approvedThere = store([`${PREFIX}/srv/real`]);
const backend = (kind: 'local' | 'remote', open = true) => ({
  kind,
  harnessTerminalSupport: vi.fn(async () => ({ open, resume: open })),
});

let resolve: ReturnType<typeof vi.fn<(dir: string) => Promise<string | null>>>;
let findExe: ReturnType<typeof vi.fn<HarnessHost['findExe']>>;
let host: HarnessHost;
beforeEach(() => {
  // The host's own real path of the directory: it exists nowhere on this computer.
  resolve = vi.fn(async (dir: string) => (dir === '/srv/link' || dir === '/srv/real' ? '/srv/real' : null));
  findExe = vi.fn(async (harness) => ({ exe: `/home/u/bin/${harness}`, path: '/home/u/bin:/usr/bin' }));
  host = { scope: { prefix: PREFIX, resolve }, findExe };
});

const open = (request: Record<string, unknown>, consent = approvedThere, provider = backend('remote')) =>
  guardHarnessSpec(provider, request, consent, () => 'tools-read-only', undefined, host);

describe('opening a harness window on a remote host', () => {
  it.each(['claude', 'codex', 'pi'])('runs %s in the real directory of that host with the executable found there', async (harness) => {
    const spec = await open({ harness, cwd: '/srv/link', resume: ID });
    expect(spec).toMatchObject({ harness, cwd: '/srv/real', resume: ID, exe: `/home/u/bin/${harness}`, path: '/home/u/bin:/usr/bin' });
    expect(findExe).toHaveBeenCalledWith(harness);
  });

  it("is refused without that host's approval, before the host is asked for anything else; this computer's does not count", async () => {
    for (const consent of [store([]), store(['/srv/real']), store(['remote:u@other:22:/srv/real'])]) {
      await expect(open({ harness: 'claude', cwd: '/srv/link' }, consent)).rejects.toThrow('agent-consent-required');
    }
    expect(findExe).not.toHaveBeenCalled();
  });

  it('is refused when the executable is not found or cannot be asked', async () => {
    findExe.mockRejectedValue(new Error('claude was not found on box'));
    await expect(open({ harness: 'claude', cwd: '/srv/real' })).rejects.toThrow('claude was not found on box');
  });

  it('is refused for a remote backend with no host checks, before anything is asked of it', async () => {
    const provider = backend('remote');
    await expect(
      guardHarnessSpec(provider, { harness: 'claude', cwd: local }, store([local])),
    ).rejects.toThrow(HARNESS_HOST_UNCHECKED);
    expect(provider.harnessTerminalSupport).not.toHaveBeenCalled();
  });

  it('is refused where the host cannot run a harness window', async () => {
    await expect(open({ harness: 'claude', cwd: '/srv/real' }, approvedThere, backend('remote', false))).rejects.toThrow(
      /cannot run a harness/,
    );
    expect(findExe).not.toHaveBeenCalled();
  });

  it('takes no executable and no PATH from the request', async () => {
    const spec = await open({ harness: 'claude', cwd: '/srv/real', exe: '/tmp/evil', path: '/tmp/evil' });
    expect(spec!.exe).toBe('/home/u/bin/claude');
    expect(spec!.path).toBe('/home/u/bin:/usr/bin');
    // A helper that sends no PATH: none is taken from anywhere else.
    findExe.mockResolvedValue({ exe: '/home/u/bin/claude' });
    expect(await open({ harness: 'claude', cwd: '/srv/real', path: '/tmp/evil' })).not.toHaveProperty('path');
  });
});

describe('opening a harness window on this computer', () => {
  it('uses no host checks and names no executable', async () => {
    const request = { harness: 'claude', cwd: local, resume: ID, path: '/tmp/evil', exe: '/tmp/evil' };
    const spec = await guardHarnessSpec(backend('local'), request, store([local]), undefined, undefined, host);
    expect(spec).toEqual({ harness: 'claude', cwd: local, resume: ID });
    expect(findExe).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('resume in place on a remote host', () => {
  const provider = (cwd = '/srv/link') => ({
    kind: 'remote' as const,
    harnessTerminalInfo: vi.fn(async () => ({ harness: 'claude' as const, sessionId: ID, cwd, recovered: true })),
    resumeHarnessTerminal: vi.fn(async () => undefined),
  });

  it("starts with the approval of that host and an executable resolved again", async () => {
    const p = provider();
    findExe.mockResolvedValue({ exe: '/new/place/claude', path: '/new/place' });
    await resumeHarnessGuarded(p, 't1', approvedThere, undefined, host);
    expect(p.resumeHarnessTerminal).toHaveBeenCalledWith('t1', {
      harness: 'claude', sessionId: ID, cwd: '/srv/real', exe: '/new/place/claude', path: '/new/place',
    });
  });

  it('is refused without the approval there, or without host checks', async () => {
    const p = provider();
    await expect(resumeHarnessGuarded(p, 't1', store(['/srv/real']), undefined, host)).rejects.toThrow('agent-consent-required');
    await expect(resumeHarnessGuarded(p, 't1', approvedThere)).rejects.toThrow(HARNESS_HOST_UNCHECKED);
    expect(p.resumeHarnessTerminal).not.toHaveBeenCalled();
  });

  it('on this computer passes no executable', async () => {
    const p = { ...provider(local), kind: 'local' as const };
    await resumeHarnessGuarded(p, 't1', store([local]), undefined, host);
    expect(p.resumeHarnessTerminal).toHaveBeenCalledWith('t1', { harness: 'claude', sessionId: ID, cwd: local });
  });
});
