// @vitest-environment node
/**
 * Wave A3 (ranks 34, 35, 37): the client side of the helper's short agy commands (`agent-threads agy`, `agent-fork agy`,
 * `agent-usage agy`), over a stand-in helper channel. The helper side is remote-helper/agent_agy_oneshot_test.go.
 */
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  BrokerClient,
  HELPER_TOO_OLD_FOR_AGY_FORK,
  HELPER_TOO_OLD_FOR_AGY_LIST,
  HELPER_TOO_OLD_FOR_AGY_USAGE,
  parseAgyUsage,
} from './client';
import { remoteCommand, type BrokerSpawn } from './spawn';

const SOURCE = '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const FORKED = '0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6';
const BANNER = '2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n';

/** A helper that answers each command with `answer(argv)`, recording what it was asked. */
function recording(answer: (argv: readonly string[]) => { stdout?: string; stderr?: string }) {
  const asked: string[][] = [];
  const spawnFake: BrokerSpawn = {
    open: async (argv) => {
      asked.push([...argv]);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const a = answer(argv);
      stderr.end(a.stderr ?? '');
      stdout.end(a.stdout ?? '');
      return { stdin, stdout, stderr, kill: () => undefined };
    },
  };
  return { asked, client: new BrokerClient(spawnFake, randomBytes(32).toString('hex')) };
}

describe("agy's earlier sessions through the helper", () => {
  it('asks agent-threads agy and lists what it answers, with no action', async () => {
    const { asked, client } = recording(() => ({
      stdout: `{"sessions":[{"id":"${SOURCE}","title":"fix it","updatedAt":5}],"actions":[]}\n`,
    }));
    await expect(client.threads('agy', '/srv/app')).resolves.toEqual([{ id: SOURCE, title: 'fix it', updatedAt: 5 }]);
    expect(asked).toEqual([['agent-threads', 'agy', '/srv/app']]);
  });

  it('says a helper that predates the agy list is too old, never "no sessions"', async () => {
    for (const old of [{ stderr: 'usage: agent-threads <claude|codex|pi> <absolute directory> [archived]\n' }, { stderr: BANNER }, {}]) {
      await expect(recording(() => old).client.threads('agy', '/srv/app')).rejects.toMatchObject({ code: 'refused', message: HELPER_TOO_OLD_FOR_AGY_LIST });
    }
    // The command's own refusal (agy not signed in, not found) is shown as it is.
    await expect(recording(() => ({ stderr: 'agent-threads: agy is not signed in on this host\n' })).client.threads('agy', '/srv/app')).rejects.toThrow(
      /agy is not signed in/,
    );
  });

  it('runs the agy commands through a login shell, which resolves agy on a host', () => {
    expect(remoteCommand('/h', ['agent-threads', 'agy', '/p'])).toContain('-lc');
    expect(remoteCommand('/h', ['agent-fork', 'agy', '/p', SOURCE])).toContain('-lc');
    expect(remoteCommand('/h', ['agent-usage', 'agy'])).toContain('-lc');
  });
});

describe('agy fork through the helper', () => {
  it('asks agent-fork agy for the directory and the source, and answers the new id', async () => {
    const { asked, client } = recording(() => ({ stdout: `{"ok":true,"sessionId":"${FORKED}"}\n` }));
    await expect(client.agyFork('/srv/app', SOURCE)).resolves.toBe(FORKED);
    expect(asked).toEqual([['agent-fork', 'agy', '/srv/app', SOURCE]]);
  });

  it('refuses a source that is not an agy session id before asking anything', async () => {
    const { asked, client } = recording(() => ({ stdout: `{"ok":true,"sessionId":"${FORKED}"}\n` }));
    await expect(client.agyFork('/srv/app', `pending-${SOURCE}`)).rejects.toMatchObject({ code: 'protocol' });
    expect(asked).toEqual([]);
  });

  it("refuses an answer that is not a new agy session id", async () => {
    for (const stdout of [`{"ok":true,"sessionId":"${SOURCE}"}\n`, '{"ok":true,"sessionId":"fork-1"}\n', `{"sessionId":"${FORKED}"}\n`]) {
      await expect(recording(() => ({ stdout })).client.agyFork('/srv/app', SOURCE)).rejects.toMatchObject({ code: 'protocol' });
    }
  });

  it('words a refusal without the command name, and says an older helper cannot fork', async () => {
    await expect(recording(() => ({ stderr: 'agent-fork: agy does not have this conversation on this host\n' })).client.agyFork('/srv/app', SOURCE)).rejects.toThrow(
      /^agy does not have this conversation on this host$/,
    );
    for (const old of [{ stderr: BANNER }, {}]) {
      await expect(recording(() => old).client.agyFork('/srv/app', SOURCE)).rejects.toMatchObject({ message: HELPER_TOO_OLD_FOR_AGY_FORK });
    }
  });
});

describe("agy's plan limits through the helper", () => {
  it('asks agent-usage agy and keeps only the figures it can read, and every group (one with no window too)', async () => {
    const groups = [
      { name: 'Gemini Models', models: [], fiveHour: { remaining: 0.5, resetsAt: 1766415600 }, weekly: { remaining: 0.75 } },
      { name: 'Claude and GPT models', models: ['claude-sonnet', 5, ''], weekly: { remaining: 1.5, resetsAt: -1 } },
      { name: 'none', models: [], fiveHour: { remaining: 'x' } },
      'junk',
    ];
    const { asked, client } = recording(() => ({ stdout: `${JSON.stringify({ ok: true, groups })}\n` }));
    await expect(client.agyUsage()).resolves.toEqual([
      { name: 'Gemini Models', models: [], fiveHour: { remaining: 0.5, resetsAt: 1766415600 }, weekly: { remaining: 0.75 } },
      { name: 'Claude and GPT models', models: ['claude-sonnet'], weekly: { remaining: 1 } },
      // Kept with no window: dropping it would make another group "the only one" (B2).
      { name: 'none', models: [] },
    ]);
    expect(asked).toEqual([['agent-usage', 'agy']]);
  });

  it('bounds what it keeps, and refuses an answer with no list', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `g${i}`.repeat(80), models: Array.from({ length: 80 }, (_, j) => `m${j}`), weekly: { remaining: 0.5 } }));
    const got = parseAgyUsage(many);
    expect(got).toHaveLength(20);
    expect(got[0]!.name.length).toBeLessThanOrEqual(100);
    expect(got[0]!.models).toHaveLength(50);
    expect(() => parseAgyUsage({})).toThrow(/something else/);
  });

  it("says an older helper cannot read the limits only on its banner, never on a channel that ended without output", async () => {
    await expect(recording(() => ({ stderr: BANNER })).client.agyUsage()).rejects.toMatchObject({ message: HELPER_TOO_OLD_FOR_AGY_USAGE });
    // A drop is not "too old": the view would stop reading the limits for its whole life.
    const dropped = await recording(() => ({})).client.agyUsage().catch((e: unknown) => e as Error);
    expect(dropped).toMatchObject({ code: 'closed' });
    expect((dropped as Error).message).not.toBe(HELPER_TOO_OLD_FOR_AGY_USAGE);
    await expect(recording(() => ({ stdout: '{"groups":[]}\n' })).client.agyUsage()).rejects.toMatchObject({ code: 'protocol' });
  });
});
