/**
 * The Claude CLI is the host's own (the app ships none): every Claude start names the oldest CLI this app's SDK
 * speaks to, the helper checks the host's `claude --version` against it before it starts anything, and main says in
 * the tab why a start was refused, naming the host. A real helper, a stand-in `claude` (never the real one).
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';
import { BrokerClient, LocalBrokerSpawn, type BrokerSpec } from './host/broker';
import { ClaudeAdapter } from './host/claude/adapter';
import { claudeHelperTooOld, claudeNotFound, claudeTooOld, claudeVersionUnreadable } from './host/claude/refusal';
import { BrokerAgentManager, type BrokerManagerDeps } from './brokerManager';
import { buildHelper, installFake, removeBrokerState, stopBrokers, until } from './testing/brokerRig';

let work: string;
let bin: string;
let helper: string;
let hash: string;
let env: NodeJS.ProcessEnv;
let client: SpecClient;
const managers: BrokerAgentManager[] = [];

/** The client, recording every spec a start sends. */
class SpecClient extends BrokerClient {
  readonly specs: BrokerSpec[] = [];
  override start(id: string, spec: BrokerSpec): ReturnType<BrokerClient['start']> {
    this.specs.push(spec);
    return super.start(id, spec);
  }
}

/** What the stand-in prints for `--version`: the contents of `<bin>/claude.version`, else the floor. */
const setVersion = (v: string | null): void => {
  if (v === null) rmSync(join(bin, 'claude.version'), { force: true });
  else writeFileSync(join(bin, 'claude.version'), v);
};

const FAKE_CLAUDE = (versionFile: string): string => `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') {
  console.log(fs.existsSync(${JSON.stringify(versionFile)}) ? fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8').trim() : '${CLAUDE_MIN_VERSION} (Claude Code)');
  process.exit(0);
}
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') {
    const response = m.request.subtype === 'mcp_status' ? { mcpServers: [] }
      : { commands: [], models: [], output_style: 'default', available_output_styles: [], account: {}, current_permission_mode: 'default' };
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  }
});
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = realpathSync(mkdtempSync(join(tmpdir(), 'clv-')));
  bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  installFake(bin, 'claude', FAKE_CLAUDE(join(bin, 'claude.version')));
  env = { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new SpecClient(new LocalBrokerSpawn(helper, env), hash);
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  await stopBrokers(client);
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
});

const manager = (over: Partial<BrokerManagerDeps> = {}, via: BrokerClient = client): BrokerAgentManager => {
  const m = new BrokerAgentManager({
    profileHash: () => hash,
    client: () => via,
    startClient: async () => via,
    adapter: () => new ClaudeAdapter({ auth: async () => null, statusDelayMs: 0, sessions: { list: async () => [], history: async () => [], rename: async () => true } }),
    hostName: () => 'host-a',
    retryMs: 20,
    slowRetryMs: 50,
    ...over,
  });
  managers.push(m);
  return m;
};
let n = 0;
const newRoot = (): string => {
  const d = join(work, `r${++n}`);
  mkdirSync(d);
  return d;
};
const ref = (agentId: string) => ({ projectId: 'p1', agentId });
const brokersAt = async (root: string) => (await client.list()).filter((b) => b.root === root && b.live);

describe("a Claude start runs the host's own CLI, at least the SDK's floor", () => {
  it('names the floor in every start and starts with a CLI at it', async () => {
    const m = manager();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'claude', root, title: 'T' });
    expect(client.specs.at(-1)).toMatchObject({ harness: 'claude', minVersion: CLAUDE_MIN_VERSION });
    await until(() => m.snapshot(ref(id))?.link === 'attached', 'the session');
    expect(await brokersAt(root)).toHaveLength(1);
  });

  it('refuses an older CLI in words that name the host, starting nothing', async () => {
    const m = manager();
    const root = newRoot();
    setVersion('2.0.0 (Claude Code)');
    try {
      await expect(m.start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(
        claudeTooOld('host-a', '2.0.0', CLAUDE_MIN_VERSION),
      );
      setVersion('Claude Code');
      await expect(m.start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(claudeVersionUnreadable('host-a'));
    } finally {
      setVersion(null);
    }
    expect(await brokersAt(root)).toEqual([]);
  });

  it('refuses a host with no CLI on its PATH, and says "this host" when its name is not known', async () => {
    const noClaude = new BrokerClient(new LocalBrokerSpawn(helper, { PATH: '/usr/bin:/bin', HOME: work }), hash);
    const root = newRoot();
    await expect(manager({}, noClaude).start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(claudeNotFound('host-a'));
    await expect(
      manager({ hostName: () => null }, noClaude).start({ projectId: 'p1', harness: 'claude', root, title: 'T' }),
    ).rejects.toThrow(claudeNotFound('this host'));
    expect(await brokersAt(root)).toEqual([]);
  });

  it('says to update the helper when an older one refuses the floor (its own words, through the real client)', async () => {
    // What a helper from before this check prints for a Claude spec naming `minVersion` (both vintages).
    for (const [name, words] of [
      ['pi-floor-helper', 'agent-start: agent spec: tool access and a minimum version belong to pi'],
      ['pre-pi-helper', 'agent-start: agent spec: unknown field "minVersion"'],
    ] as const) {
      const old = join(bin, name);
      writeFileSync(old, `#!/bin/sh\ncat >/dev/null\necho '${words}' >&2\nexit 2\n`);
      chmodSync(old, 0o755);
      const oldClient = new BrokerClient(new LocalBrokerSpawn(old, env), hash);
      await expect(manager({}, oldClient).start({ projectId: 'p1', harness: 'claude', root: newRoot(), title: 'T' })).rejects.toThrow(
        claudeHelperTooOld('host-a'),
      );
    }
  });

  it('a resume of a session a live broker runs attaches to it whatever CLI the host has now', async () => {
    const m = manager();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'claude', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.session?.sessionId !== undefined, 'the session id');
    const sessionId = m.snapshot(ref(id))!.session!.sessionId;
    const sent = client.specs.length;
    setVersion('1.0.0 (Claude Code)');
    try {
      const other = manager();
      await other.start({ projectId: 'p1', harness: 'claude', root, title: 'T', resume: sessionId });
    } finally {
      setVersion(null);
    }
    // Nothing was launched (no spec sent, so no version asked), and the one broker still runs.
    expect(client.specs.length).toBe(sent);
    expect(await brokersAt(root)).toHaveLength(1);
  });
});
