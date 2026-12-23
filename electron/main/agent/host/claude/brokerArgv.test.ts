// @vitest-environment node
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

// The remote helper's broker builds the claude binary's argv and environment itself
// (remote-helper/agent_spec.go) and ignores the SDK's. This pins that list against
// what the installed SDK builds for the adapter's options, using the SDK's own spawn
// hook, so no binary starts and no quota is used. An SDK upgrade that changes a flag
// fails here instead of drifting; update the fixture and the Go builder together.
const FIXTURE = join(process.cwd(), 'src/shared/agent/fixtures/claude-broker-argv.json');
const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  sessionId: string;
  forkFrom: string;
  new: string[];
  fork: string[];
  forkBypass: string[];
  bypass: string[];
  resume: string[];
  env: Record<string, string>;
};

async function sdkSpawn(resume: boolean, allowBypass = false, fork = false): Promise<{ args: string[]; env: Record<string, string | undefined> }> {
  const ac = new AbortController();
  let captured: { args: string[]; env: Record<string, string | undefined> } | undefined;
  const q = query({
    prompt: (async function* () {
      await new Promise(() => {});
      yield { type: 'user' as const, message: { role: 'user' as const, content: '' }, parent_tool_use_id: null };
    })(),
    options: {
      cwd: '/tmp',
      // The adapter's options for each launch (`ClaudeAdapter.start`): a fork names the new id and forks the source.
      ...(resume ? { resume: fx.sessionId } : fork ? { resume: fx.forkFrom, forkSession: true, sessionId: fx.sessionId } : { sessionId: fx.sessionId }),
      permissionMode: 'default',
      ...(allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
      disallowedTools: ['EnterPlanMode'],
      settingSources: ['user', 'project', 'local'],
      persistSession: true,
      includePartialMessages: true,
      enableFileCheckpointing: true,
      env: { PATH: '/usr/bin', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' },
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      pathToClaudeCodeExecutable: '/bin/true',
      canUseTool: async () => ({ behavior: 'deny', message: 'x' }),
      abortController: ac,
      spawnClaudeCodeProcess: (o) => {
        captured = { args: o.args, env: o.env };
        const p = new EventEmitter() as EventEmitter & Record<string, unknown>;
        p.stdin = new PassThrough();
        p.stdout = new PassThrough();
        p.killed = false;
        p.exitCode = null;
        p.kill = () => true;
        return p as never;
      },
    },
  });
  void q.next().catch(() => {});
  for (let i = 0; i < 100 && !captured; i++) await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  if (!captured) throw new Error('the SDK never spawned');
  return captured;
}

describe('broker argv and environment equal the SDK', () => {
  it('a new session', async () => {
    expect((await sdkSpawn(false)).args).toEqual(fx.new);
  });
  it('a new session started allowing bypass mode', async () => {
    expect((await sdkSpawn(false, true)).args).toEqual(fx.bypass);
  });
  it('a resumed session', async () => {
    expect((await sdkSpawn(true)).args).toEqual(fx.resume);
  });
  it('a fork of another session', async () => {
    expect((await sdkSpawn(false, false, true)).args).toEqual(fx.fork);
  });
  it('a fork started allowing bypass mode', async () => {
    expect((await sdkSpawn(false, true, true)).args).toEqual(fx.forkBypass);
  });
  it('the fixed environment the SDK and adapter add', async () => {
    const { env } = await sdkSpawn(false);
    for (const [k, v] of Object.entries(fx.env)) expect(env[k], k).toBe(v);
  });
});
