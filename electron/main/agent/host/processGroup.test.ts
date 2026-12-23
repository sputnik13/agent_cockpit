import { describe, expect, it, vi } from 'vitest';
import { groupAlive, HARNESS_MARKER_ENV, killRecordedGroup, processStartTime, signalGroup, spawnGroup, stopGroup } from './processGroup';

describe('harness process group', () => {
  it('ends a grandchild that ignores stdin EOF and SIGTERM, and resolves only then', async () => {
    const child = spawnGroup('/bin/sh', ['-c', "trap '' TERM; sleep 60 & echo up; wait"], { stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((r) => child.stdout!.once('data', r));
    const pgid = child.pid!;
    expect(processStartTime(pgid)).not.toBeNull();
    await stopGroup(child, { eofMs: 100, termMs: 100 });
    expect(groupAlive(pgid)).toBe(false);
    expect(processStartTime(pgid)).toBeNull();
  });
});

describe('a harness group recorded by an earlier host', () => {
  const leader = async (script: string, marker = 'm1') => {
    const child = spawnGroup('/bin/sh', ['-c', script], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, [HARNESS_MARKER_ENV]: marker },
    });
    await new Promise((r) => child.stdout!.once('data', r));
    return child;
  };
  // Node's environment can be read; that of macOS's own binaries cannot.
  const member = `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)' >/dev/null &`;

  it('is left alone without a leader unless its members carry the marker', async () => {
    const child = await leader(`${member} echo up`, 'theirs');
    const pgid = child.pid!;
    try {
      if (child.exitCode === null) await new Promise((r) => child.once('exit', r));
      await new Promise((r) => setTimeout(r, 300));
      expect(await killRecordedGroup({ pgid, marker: 'ours' }, 500)).toBe(true);
      expect(await killRecordedGroup({ pgid }, 500)).toBe(true);
      expect(groupAlive(pgid)).toBe(true);
      expect(await killRecordedGroup({ pgid, marker: 'theirs' }, 500)).toBe(false);
      expect(groupAlive(pgid)).toBe(false);
    } finally {
      signalGroup(pgid, 'SIGKILL');
    }
  });

  it('is left alone when its pid is alive with another start time', async () => {
    const child = await leader('echo up; sleep 60');
    const pgid = child.pid!;
    await killRecordedGroup({ pgid, started: 'Thu Jan  1 00:00:00 1970', marker: 'm1' }, 500);
    expect(groupAlive(pgid)).toBe(true);
    // The recorded time does not depend on the time zone of whoever reads it.
    const recorded = processStartTime(pgid)!;
    const zone = process.env['TZ'];
    process.env['TZ'] = 'Pacific/Kiritimati';
    try {
      expect(processStartTime(pgid)).toBe(recorded);
      await killRecordedGroup({ pgid, started: recorded }, 500);
    } finally {
      if (zone === undefined) delete process.env['TZ'];
      else process.env['TZ'] = zone;
      signalGroup(pgid, 'SIGKILL');
    }
    expect(groupAlive(pgid)).toBe(false);
  });

  it.each([0, 1, -1, 1.5, Number.NaN])('never signals group %s', async (pgid) => {
    // Never signal for real, even if the check were broken.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      expect(await killRecordedGroup({ pgid, marker: 'm' }, 100)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});
