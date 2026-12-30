// @vitest-environment node
/**
 * The older Cursor agent as a host's only grok, end to end over the REAL helper (built from `remote-helper/`), on
 * this computer and through the remote route (an exec channel's minimal PATH, the agent on PATH only through the login
 * shell). The stand-in has the older agent's install layout and leaves a mark when it is run: `agent-which` names it
 * apart, and no native path (a start, the earlier-sessions list) runs it, with grok's argv or any other.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CURSOR_AGENT_NATIVE_REFUSAL } from '@shared/agent/grok';
import { BrokerClient, LocalBrokerSpawn } from './host/broker';
import { buildHelper, remoteStandIn, removeBrokerState } from './testing/brokerRig';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'ac-cursor-')));
const helper = join(work, 'helper');
const bin = join(work, 'bin');
const proj = join(work, 'proj');
const ran = join(work, 'ran');
const hash = randomBytes(32).toString('hex');
let local: BrokerClient;
let remote: BrokerClient;

beforeAll(() => {
  mkdirSync(bin);
  mkdirSync(proj);
  buildHelper(helper);
  const real = join(work, 'share', 'cursor-agent', 'versions', '2026.12.29-abc1234', 'cursor-agent');
  mkdirSync(join(real, '..'), { recursive: true });
  writeFileSync(real, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(real, 0o755);
  symlinkSync(real, join(bin, 'agent'));
  local = new BrokerClient(new LocalBrokerSpawn(helper, { PATH: `${bin}:/usr/bin:/bin`, HOME: work }), hash);
  remote = remoteStandIn(work, helper, hash, bin).remoteClient;
}, 120_000);

afterAll(() => {
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
});

const spec = { harness: 'grok' as const, projectRoot: proj, dir: proj, sessionId: 'pending-0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b', resume: false, projectId: 'p1', profileHash: hash };

describe.each([
  ['this computer', () => local],
  ['a remote host', () => remote],
])('the older Cursor agent on %s', (_where, client) => {
  it('is named apart by agent-which, for grok alone, marked for a terminal tab', async () => {
    await expect(client().which('grok')).resolves.toMatchObject({ exe: join(bin, 'agent'), legacyCursorAgent: true });
    await expect(client().which('claude')).resolves.toBeNull();
  });

  it('is never run by a native start or by the earlier-sessions list', async () => {
    await expect(client().threads('grok', proj)).rejects.toThrow(CURSOR_AGENT_NATIVE_REFUSAL);
    await expect(client().start('legacystart1', spec)).rejects.toThrow(CURSOR_AGENT_NATIVE_REFUSAL);
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : null).toBeNull();
  });
});
