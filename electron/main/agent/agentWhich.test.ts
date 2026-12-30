// @vitest-environment node
/**
 * `agent-which` end to end (T19): the real helper, run as a remote host runs it (an exec channel's minimal PATH, the
 * harness on PATH only through the login shell), over stand-in harness scripts that are never run.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanHostPath } from '@shared/agent/terminalCommand';
import { buildHelper, installFake, remoteStandIn } from './testing/brokerRig';
import type { BrokerClient } from './host/broker';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'ac-which-')));
const helper = join(work, 'helper');
const bin = join(work, 'bin');
const hash = 'a1'.repeat(32);
let client: BrokerClient;
let older: BrokerClient;

beforeAll(() => {
  mkdirSync(bin);
  buildHelper(helper);
  installFake(bin, 'claude', '#!/bin/sh\nexit 1\n');
  installFake(bin, 'grok', '#!/bin/sh\nexit 1\n');
  client = remoteStandIn(work, helper, hash, bin).remoteClient;
  // A helper from before `agent-which`: the word falls through to its request server, which exits with an error.
  const old = join(work, 'old');
  mkdirSync(old);
  installFake(old, 'helper', '#!/bin/sh\necho "unknown method" >&2\nexit 1\n');
  older = remoteStandIn(old, join(old, 'helper'), hash, bin).remoteClient;
}, 120_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('BrokerClient.which', () => {
  it("answers the absolute path found on the host's login PATH", async () => {
    await expect(client.which('claude')).resolves.toMatchObject({ exe: join(bin, 'claude') });
    await expect(client.which('grok')).resolves.toMatchObject({ exe: join(bin, 'grok') });
  });

  it('starts a script harness in the daemon\'s environment only with the PATH it answered', async () => {
    // The harness is a `#!/usr/bin/env` script whose interpreter is only on the login PATH, as an npm install is.
    installFake(bin, 'ac-fake-interpreter', '#!/bin/sh\necho interpreted "$@"\n');
    installFake(bin, 'pi', '#!/usr/bin/env ac-fake-interpreter\n');
    const found = (await client.which('pi'))!;
    const path = cleanHostPath(found.envPath)!;
    // The pane's trampoline under the mux daemon's sshd environment: only the minimal PATH.
    const pane = (operands: string[]) =>
      spawnSync('/usr/bin/env', ['BYOBU_DISABLE=1', ...operands, found.exe], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    expect(pane([]).status).not.toBe(0);
    expect(pane([]).stderr).toContain('ac-fake-interpreter');
    expect(pane([`PATH=${path}`]).stdout).toContain('interpreted');
  });

  it('answers null for a harness that is not there', async () => {
    await expect(client.which('codex')).resolves.toBeNull();
  });

  it('rejects when an older helper does not know the command', async () => {
    await expect(older.which('claude')).rejects.toThrow();
  });
});
