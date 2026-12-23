/** The gate in front of a harness terminal window: backend support, consent for the real path, validation. */
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AppSettings } from '@shared/settings';
import { guardHarnessSpec, resumeHarnessGuarded } from './harnessTerminal';

const UUID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-harness-term-')));
const dir = join(root, 'proj');
mkdirSync(dir);
const link = join(root, 'link');
symlinkSync(dir, link);

const store = (claude: string[] = [], pi: string[] = [], agy: string[] = []) => ({
  load: () => ({ agentConsent: { claude, codex: [], pi, agy } }) as unknown as AppSettings,
  save: () => {
    throw new Error('the gate never writes consent');
  },
});
const supports = (open: boolean) => ({ harnessTerminalSupport: async () => ({ open, resume: false }) });

describe('guardHarnessSpec', () => {
  it('passes no spec through untouched', async () => {
    expect(await guardHarnessSpec(supports(true), undefined, store())).toBeUndefined();
  });

  it('refuses a directory with no recorded consent, naming the typed error', async () => {
    await expect(guardHarnessSpec(supports(true), { harness: 'claude', cwd: dir, resume: UUID }, store())).rejects.toThrow(
      'agent-consent-required',
    );
  });

  it('refuses when the consent is for the other harness', async () => {
    await expect(guardHarnessSpec(supports(true), { harness: 'codex', cwd: dir, resume: 'abc' }, store([dir]))).rejects.toThrow(
      'agent-consent-required',
    );
  });

  it('approves under the resolved real path and returns it, so a symlink cannot redirect the harness', async () => {
    const spec = await guardHarnessSpec(supports(true), { harness: 'claude', cwd: link, resume: UUID }, store([dir]));
    expect(spec).toEqual({ harness: 'claude', cwd: dir, resume: UUID });
  });

  it('refuses where the backend or project cannot run a harness window', async () => {
    await expect(guardHarnessSpec(supports(false), { harness: 'claude', cwd: dir }, store([dir]))).rejects.toThrow(
      'cannot run a harness',
    );
  });

  it('refuses a bad session id, an unknown harness and a non-object before anything starts', async () => {
    await expect(
      guardHarnessSpec(supports(true), { harness: 'claude', cwd: dir, resume: '$(id)' }, store([dir])),
    ).rejects.toThrow('invalid session id');
    await expect(guardHarnessSpec(supports(true), { harness: 'bash', cwd: dir }, store([dir]))).rejects.toThrow('unknown harness');
    await expect(guardHarnessSpec(supports(true), 'claude', store([dir]))).rejects.toThrow('invalid harness terminal request');
    await expect(guardHarnessSpec(supports(true), { harness: 'claude', cwd: 5 }, store([dir]))).rejects.toThrow('directory');
  });
});

describe('guardHarnessSpec for Pi (PT19)', () => {
  const PI = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
  const asked: Array<string | undefined> = [];
  const level = (l: 'tools-configured' | 'tools-read-only') => (id: string | undefined) => (asked.push(id), l);

  it('takes the level from main for the session it opens, never from the request', async () => {
    asked.length = 0;
    const spec = await guardHarnessSpec(supports(true), { harness: 'pi', cwd: link, resume: PI }, store([], [dir]), level('tools-read-only'));
    expect(spec).toEqual({ harness: 'pi', cwd: dir, resume: PI, toolAccess: 'tools-read-only' });
    expect(asked).toEqual([PI]);
    await expect(
      guardHarnessSpec(supports(true), { harness: 'pi', cwd: dir, resume: PI, toolAccess: 'tools-configured' }, store([], [dir]), level('tools-read-only')),
    ).rejects.toThrow('set by main');
  });

  it('refuses without the Pi approval, without a level source, and with an id outside the pattern', async () => {
    await expect(guardHarnessSpec(supports(true), { harness: 'pi', cwd: dir, resume: PI }, store([dir]), level('tools-configured'))).rejects.toThrow(
      'agent-consent-required',
    );
    await expect(guardHarnessSpec(supports(true), { harness: 'pi', cwd: dir, resume: PI }, store([], [dir]))).rejects.toThrow('cannot run Pi');
    await expect(
      guardHarnessSpec(supports(true), { harness: 'pi', cwd: dir, resume: 'thread-12345678' }, store([], [dir]), level('tools-configured')),
    ).rejects.toThrow('invalid session id');
  });
});

describe('guardHarnessSpec for agy (AT30)', () => {
  const AGY = '325bfd55-a66d-4959-b6b1-533b63671451';
  it('refuses an agy terminal window before consent or any window, even with consent', async () => {
    let asked = false;
    const provider = { harnessTerminalSupport: async () => ((asked = true), { open: true, resume: true }) };
    for (const spec of [{ harness: 'agy', cwd: dir }, { harness: 'agy', cwd: dir, resume: AGY }]) {
      await expect(guardHarnessSpec(provider, spec, store([], [], [dir]))).rejects.toThrow(/no terminal view/);
    }
    expect(asked).toBe(false);
  });
});

describe('resumeHarnessGuarded (the terminal:harness-resume handler)', () => {
  const provider = (info: { harness: 'claude' | 'codex' | 'pi' | 'agy'; sessionId: string; cwd: string; recovered: boolean } | null) => {
    const resumed: Array<{ id: string; expected: unknown }> = [];
    return {
      resumed,
      harnessTerminalInfo: async () => info,
      resumeHarnessTerminal: async (id: string, expected?: unknown) => void resumed.push({ id, expected }),
    };
  };

  it('resumes in the consent-resolved REAL path, naming the harness and session it checked', async () => {
    // The stored directory is a symlink to the approved one: the process must start in the approved real path.
    const p = provider({ harness: 'claude', sessionId: UUID, cwd: link, recovered: true });
    await resumeHarnessGuarded(p, 'k1', store([dir]));
    expect(p.resumed).toEqual([{ id: 'k1', expected: { harness: 'claude', sessionId: UUID, cwd: dir } }]);
  });

  it('refuses without a consent record for that directory and starts nothing', async () => {
    const p = provider({ harness: 'claude', sessionId: UUID, cwd: dir, recovered: true });
    await expect(resumeHarnessGuarded(p, 'k1', store())).rejects.toThrow('agent-consent-required');
    expect(p.resumed).toEqual([]);
  });

  it('refuses a terminal with no recorded harness session', async () => {
    const p = provider(null);
    await expect(resumeHarnessGuarded(p, 'k1', store([dir]))).rejects.toThrow('no recorded harness session');
    expect(p.resumed).toEqual([]);
  });

  it("a Pi window resumes at the session's recorded level, read when it resumes", async () => {
    const PI = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
    const p = provider({ harness: 'pi', sessionId: PI, cwd: dir, recovered: true });
    await expect(resumeHarnessGuarded(p, 'k1', store([], [dir]))).rejects.toThrow('cannot run Pi');
    await resumeHarnessGuarded(p, 'k1', store([], [dir]), () => 'tools-read-only');
    expect(p.resumed).toEqual([{ id: 'k1', expected: { harness: 'pi', sessionId: PI, cwd: dir, toolAccess: 'tools-read-only' } }]);
  });

  it('refuses to resume a recorded agy window (AT30), with consent', async () => {
    const p = provider({ harness: 'agy', sessionId: '325bfd55-a66d-4959-b6b1-533b63671451', cwd: dir, recovered: true });
    await expect(resumeHarnessGuarded(p, 'k1', store([], [], [dir]))).rejects.toThrow(/no terminal view/);
    expect(p.resumed).toEqual([]);
  });
});
