// @vitest-environment node
/**
 * The gate in front of a grok terminal pane (T2, T4, T7, T8 pick cases, T24's re-list, T31): main picks the new id
 * and the executable; an earlier session is started only when nothing holds it and grok's list returns it. Nothing
 * holding it includes the native side (GT26, the one-writer rule): a broker running it, an agent tab remembered on it
 * and a native start of it under way.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import {
  GROK_HELD,
  GROK_HELD_NATIVE,
  GROK_NO_EARLIER_SESSION,
  GROK_HOLDERS_UNREADABLE,
  GROK_LIST_UNREADABLE,
  GROK_NO_RESUME,
  GROK_SESSION_NOT_LISTED,
  guardHarnessSpec,
  releaseHarnessSpec,
  resumeHarnessGuarded,
  type GrokOpenDeps,
} from './harnessTerminal';

const ID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const NEW = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
const EXE = '/opt/grok/bin/grok';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-grok-term-')));
const dir = join(root, 'proj');
mkdirSync(dir);
const link = join(root, 'link');
symlinkSync(dir, link);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const store = (grok: string[] = [dir]) => ({
  load: () => ({ agentConsent: { claude: [dir], codex: [], pi: [], agy: [], grok } }) as unknown as AppSettings,
  save: () => {
    throw new Error('the gate never writes consent');
  },
});
const backend = { harnessTerminalSupport: async () => ({ open: true, resume: true }) };

let deps: { [K in keyof GrokOpenDeps]: ReturnType<typeof vi.fn> };
beforeEach(() => {
  deps = {
    findExe: vi.fn(async () => ({ exe: EXE })),
    newId: vi.fn(() => NEW),
    terminals: vi.fn(async () => []),
    brokers: vi.fn(async () => []),
    listSessions: vi.fn(async () => [{ id: ID }]),
    remembered: vi.fn(() => []),
    starting: vi.fn(() => false),
  };
});
const open = (request: Record<string, unknown>, consent = store()) =>
  guardHarnessSpec(backend, { harness: 'grok', cwd: dir, ...request }, consent, undefined, deps as unknown as GrokOpenDeps);

describe('a new grok session', () => {
  it('takes its id and executable from main (T2)', async () => {
    expect(await open({})).toEqual({ harness: 'grok', cwd: dir, exe: EXE, newSessionId: NEW });
    expect(deps.listSessions).not.toHaveBeenCalled();
  });

  it.each([{ newSessionId: ID }, { exe: '/tmp/evil' }, { args: ['--trust'] }])(
    'refuses a request that names %o',
    async (extra) => {
      await expect(open(extra)).rejects.toThrow('names a directory');
    },
  );

  it('is refused without the approval, before the executable is looked for; with it, runs in the real path (T4)', async () => {
    await expect(open({}, store([]))).rejects.toThrow('agent-consent-required');
    expect(deps.findExe).not.toHaveBeenCalled();
    expect(await guardHarnessSpec(backend, { harness: 'grok', cwd: link }, store(), undefined, deps as unknown as GrokOpenDeps)).toMatchObject({
      cwd: dir,
    });
  });

  it('is refused without an executable, or with one a pane could not start', async () => {
    deps.findExe.mockResolvedValue(null);
    await expect(open({})).rejects.toThrow('grok was not found');
    deps.findExe.mockResolvedValue({ exe: '/w/a=b/grok' });
    await expect(open({})).rejects.toThrow('cannot launch');
  });
});

describe("the older Cursor agent, the host's only grok", () => {
  const AGENT = '/home/u/.local/bin/agent';
  beforeEach(() => deps.findExe.mockResolvedValue({ exe: AGENT, legacyCursorAgent: true }));

  it('opens a new session under the id main picks, marked for its own argv', async () => {
    expect(await open({})).toEqual({ harness: 'grok', cwd: dir, exe: AGENT, legacyCursorAgent: true, newSessionId: NEW });
    expect(deps.listSessions).not.toHaveBeenCalled();
  });

  it('is refused without the approval, before the executable is looked for', async () => {
    await expect(open({}, store([]))).rejects.toThrow('agent-consent-required');
    expect(deps.findExe).not.toHaveBeenCalled();
  });

  it('cannot be named by the request', async () => {
    await expect(open({ legacyCursorAgent: true })).rejects.toThrow('names a directory');
  });

  it('refuses an earlier session: nothing can check that it exists, and a wrong id would open an empty chat', async () => {
    await expect(open({ resume: ID })).rejects.toThrow(GROK_NO_EARLIER_SESSION);
    expect(deps.listSessions).not.toHaveBeenCalled();
    // Nothing is left counted as starting.
    await expect(open({ resume: ID })).rejects.toThrow(GROK_NO_EARLIER_SESSION);
  });
});

describe('an earlier grok session', () => {
  it('starts when nothing holds it and grok lists it for the real directory', async () => {
    const spec = await guardHarnessSpec(backend, { harness: 'grok', cwd: link, resume: ID }, store(), undefined, deps as unknown as GrokOpenDeps);
    expect(spec).toEqual({ harness: 'grok', cwd: dir, exe: EXE, resume: ID });
    expect(deps.listSessions).toHaveBeenCalledWith(dir);
    releaseHarnessSpec(spec);
  });

  it('is refused while a terminal pane holds it (T7)', async () => {
    deps.terminals.mockResolvedValue([{ harness: 'grok', sessionId: ID, projectId: 'other', paneId: 'pane-9' }]);
    await expect(open({ resume: ID })).rejects.toThrow(GROK_HELD);
    expect(deps.listSessions).not.toHaveBeenCalled();
  });

  // GT26, the one-writer rule from the terminal side: the native pane's holders, of any project on the host.
  it.each([
    ['a broker runs it', () => deps.brokers.mockResolvedValue([{ harness: 'grok', sessionId: ID, projectId: 'other' }])],
    ['an agent tab is remembered on it', () => deps.remembered.mockReturnValue([{ harness: 'grok', sessionId: ID }])],
    ['a native start of it is under way', () => deps.starting.mockImplementation((id: string) => id === ID)],
  ] as const)('is refused while %s, naming the agent tab (GT26)', async (_name, hold) => {
    hold();
    const err = (await open({ resume: ID }).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(GROK_HELD_NATIVE);
    expect(deps.listSessions).not.toHaveBeenCalled();
    // The refusal leaves nothing claimed: once the holder is gone the same open starts.
    deps.brokers.mockResolvedValue([]);
    deps.remembered.mockReturnValue([]);
    deps.starting.mockReturnValue(false);
    releaseHarnessSpec(await open({ resume: ID }));
  });

  it('a new grok terminal session asks none of the holders: it has no session to hold', async () => {
    deps.remembered.mockImplementation(() => {
      throw new Error('unread');
    });
    expect(await open({})).toMatchObject({ newSessionId: NEW });
    expect(deps.terminals).not.toHaveBeenCalled();
    expect(deps.brokers).not.toHaveBeenCalled();
  });

  it('is not held by another harness with the same id, or by a grok tab on another session', async () => {
    deps.terminals.mockResolvedValue([{ harness: 'claude', sessionId: ID }]);
    deps.brokers.mockResolvedValue([{ harness: 'codex', sessionId: ID }]);
    deps.remembered.mockReturnValue([{ harness: 'claude', sessionId: ID }, { harness: 'grok', sessionId: NEW }, { harness: 'grok', sessionId: null }]);
    releaseHarnessSpec(await open({ resume: ID }));
    expect(deps.starting).toHaveBeenCalledWith(ID);
  });

  it.each(['terminals', 'brokers'] as const)('is refused when %s cannot be read (T7)', async (source) => {
    deps[source].mockRejectedValue(new Error('boom'));
    await expect(open({ resume: ID })).rejects.toThrow(GROK_HOLDERS_UNREADABLE);
  });

  it('is refused when the remembered agent tabs cannot be read (GT26, fail closed)', async () => {
    deps.remembered.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(open({ resume: ID })).rejects.toThrow(GROK_HOLDERS_UNREADABLE);
    expect(deps.listSessions).not.toHaveBeenCalled();
  });

  it('is refused when grok does not list it, or the list cannot be read (T8)', async () => {
    deps.listSessions.mockResolvedValue([{ id: NEW }]);
    await expect(open({ resume: ID })).rejects.toThrow(GROK_SESSION_NOT_LISTED);
    deps.listSessions.mockRejectedValue(new Error('timed out'));
    await expect(open({ resume: ID })).rejects.toThrow(GROK_LIST_UNREADABLE);
    // A refusal leaves nothing claimed.
    deps.listSessions.mockResolvedValue([{ id: ID }]);
    releaseHarnessSpec(await open({ resume: ID }));
  });

  it('is claimed by the open under way until its pane exists', async () => {
    const first = await open({ resume: ID });
    await expect(open({ resume: ID })).rejects.toThrow(GROK_HELD);
    releaseHarnessSpec(first);
    releaseHarnessSpec(await open({ resume: ID }));
  });

  it('two opens at once make one', async () => {
    const both = await Promise.allSettled([open({ resume: ID }), open({ resume: ID })]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    for (const r of both) if (r.status === 'fulfilled') releaseHarnessSpec(r.value);
  });

  it('refuses an id that is not a UUID before anything is read', async () => {
    await expect(open({ resume: 'thread-12345678' })).rejects.toThrow('invalid session id');
    expect(deps.terminals).not.toHaveBeenCalled();
  });
});

describe('grok resume in place (T31)', () => {
  it('is refused: no pane is respawned', async () => {
    const resumeHarness = vi.fn();
    const provider = {
      harnessTerminalSupport: async () => ({ open: true, resume: true }),
      harnessTerminalInfo: async () => ({ harness: 'grok' as const, sessionId: ID, cwd: dir, recovered: true }),
      resumeHarness,
    };
    await expect(resumeHarnessGuarded(provider, 't1', store())).rejects.toThrow(GROK_NO_RESUME);
    expect(resumeHarness).not.toHaveBeenCalled();
  });
});
