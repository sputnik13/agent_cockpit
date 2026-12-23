import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPiSessionId, parsePiVersion, PI_MIN_VERSION, PI_READ_ONLY_ARGS, piVersionAtLeast } from './pi';

interface ArgvCase {
  toolAccess: string;
  sessionId: string;
  argv: string[];
}
const cases = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'pi-broker-argv.json'), 'utf8')) as { cases: ArgvCase[] }).cases;

describe('the Pi launch rules the helper shares', () => {
  it('the read-only flags are the fixture the Go helper is tested against', () => {
    const readOnly = cases.find((c) => c.toolAccess === 'tools-read-only')!;
    const full = cases.find((c) => c.toolAccess === 'tools-configured')!;
    const base = ['--mode', 'rpc', '--session-id', readOnly.sessionId];
    expect(readOnly.argv).toEqual([...base, ...PI_READ_ONLY_ARGS]);
    expect(full.argv).toEqual(base);
  });

  it('a session id is the lowercase UUID only', () => {
    expect(isPiSessionId('0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b')).toBe(true);
    for (const bad of ['0B6F4D2E-1A3C-4E5F-8A9B-0C1D2E3F4A5B', '--tools', '../x', '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b\n', 'abc', 5]) {
      expect(isPiSessionId(bad)).toBe(false);
    }
  });

  it('versions compare numerically, and an unreadable one is not enough', () => {
    expect(parsePiVersion('v1.10.0-beta')).toEqual([1, 10, 0]);
    expect(piVersionAtLeast('1.10.0', PI_MIN_VERSION)).toBe(true);
    expect(piVersionAtLeast('1.10.1', '1.10.0')).toBe(true);
    expect(piVersionAtLeast('2.0.0', '1.10.0')).toBe(true);
    expect(piVersionAtLeast('1.9.9', '1.10.0')).toBe(false);
    expect(piVersionAtLeast('1.2.0', '1.10.0')).toBe(false);
    expect(piVersionAtLeast('pi', '1.10.0')).toBe(false);
  });
});
