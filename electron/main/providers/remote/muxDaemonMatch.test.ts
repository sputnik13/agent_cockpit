/**
 * The mux daemon process match (`MUX_DAEMON_PGREP`): the one shell test the launcher's stale-socket check and the
 * dev-env scope check share. It must find this user's daemon of this home (and its handoff child), never a bridge
 * client, another home or the probing shell itself.
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import { MUX_DAEMON_PGREP } from './mux';

/** The daemon ERE exactly as the remote shell expands it for this `$HOME`. */
function daemonRegex(home: string, shell = '/bin/sh'): string {
  const arg = MUX_DAEMON_PGREP.replace('pgrep -u "$(id -u)" -f ', '');
  return execFileSync(shell, ['-c', `printf '%s' ${arg}`], { env: { ...process.env, HOME: home } }).toString();
}

describe('MUX_DAEMON_PGREP', () => {
  it('guards against matching itself and anchors at the end of the line', () => {
    expect(MUX_DAEMON_PGREP).toContain('[c]ockpit-mux'); // self-match guard
    // anchored: the daemon regex ends at end-of-line so `… bridge` clients never match
    expect(MUX_DAEMON_PGREP).toMatch(/--persist-scrollback\.\*\)\?\\\$"/);
  });

  it('daemon regex matches the daemon and handoff child, not bridge clients', () => {
    const re = new RegExp(daemonRegex('/home/u'));
    expect(re.test('/home/u/.agent-cockpit/cockpit-mux-0.1-linux-amd64 --home /home/u/.agent-cockpit/mux')).toBe(true);
    expect(
      re.test('/x/cockpit-mux-1 --home /home/u/.agent-cockpit/mux --persist-scrollback=true --socket=3'),
    ).toBe(true);
    expect(re.test('/x/cockpit-mux-1 --home /home/u/.agent-cockpit/mux bridge')).toBe(false);
    expect(re.test("sh -c pgrep -f [c]ockpit-mux[^ ]* --home /home/u/.agent-cockpit/mux")).toBe(false);
  });
});

describe('MUX_DAEMON_PGREP home matching', () => {
  const META = 'a.b+c(x)[y]{2}|^$';

  it('escapes every ERE metacharacter of $HOME and drops trailing slashes, in sh, bash and zsh', () => {
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
      const re = new RegExp(daemonRegex(`/t/${META}\\z//`, shell));
      expect(re.test(`/t/${META}\\z/.agent-cockpit/cockpit-mux-1 --home /t/${META}\\z/.agent-cockpit/mux`)).toBe(true);
      expect(re.test(`/t/${META}\\z/.agent-cockpit/cockpit-mux-1 --home /t/${META}\\z//.agent-cockpit/mux`)).toBe(true);
      // Read as a regex, the unescaped home would match this other directory.
      expect(re.test('/t/aXbbcx --home /t/aXbbcxy2/.agent-cockpit/mux')).toBe(false);
      expect(re.test(`/x/cockpit-mux-1 --home /t/${META}\\z/.agent-cockpit/mux bridge`)).toBe(false);
    }
  });

  it('finds a real daemon process whose home has metacharacters or a trailing slash, and only that home', async () => {
    const root = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cmxpg-'));
    const home = join(root, 'a.b+c(x)[y]');
    const other = join(root, 'aXb+c(x)[y]');
    const muxDir = join(home, '.agent-cockpit');
    await mkdir(muxDir, { recursive: true });
    await mkdir(other, { recursive: true });
    const fake = join(muxDir, 'cockpit-mux-0.1.0-test');
    await writeFile(fake, '#!/bin/sh\nsleep 30\n');
    await chmod(fake, 0o755);
    // Started under `HOME=<home>/`, as `"$HOME/.agent-cockpit/mux"` expands then.
    const daemon = spawn(fake, ['--home', `${home}//.agent-cockpit/mux`], { detached: true, stdio: 'ignore' });
    const probe = (h: string): number => {
      try {
        execFileSync('/bin/sh', ['-c', MUX_DAEMON_PGREP], { env: { ...process.env, HOME: h }, stdio: 'ignore' });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(probe(home)).toBe(0);
      expect(probe(`${home}/`)).toBe(0);
      expect(probe(other)).toBe(1);
    } finally {
      try {
        process.kill(-daemon.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
