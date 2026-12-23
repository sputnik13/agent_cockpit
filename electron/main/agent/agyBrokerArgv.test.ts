// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGY_LEVELS } from '@shared/agent/agy';
import { launchIdentity } from './brokerManager';

// The helper builds agy's argument list itself from typed spec fields (remote-helper/agent_spec.go, agyArgv): main
// sends only `sessionId` and `allowBypass`, never argv. This reads the fixture the Go side reads
// (TestAgyArgvEqualsTheSharedFixture) and pins what main's launch code sends for each case, so the two cannot drift:
// the skip flag is in the argv exactly when main sends `allowBypass`, which only Skip permissions sets.
const FIXTURE = join(process.cwd(), 'src/shared/agent/fixtures/agy-broker-argv.json');
const { cases, refusedSessionIds } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: Array<{ name: string; allowBypass: boolean; sessionId: string; argv: string[] }>;
  refusedSessionIds: string[];
};
const SKIP_FLAG = '--dangerously-skip-permissions';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

describe('what main sends for the agy argv fixture', () => {
  it('has the three cases the Go side checks', () => {
    expect(cases).toHaveLength(3);
    expect(refusedSessionIds.length).toBeGreaterThan(0);
  });

  for (const c of cases) {
    it(c.name, () => {
      const pending = c.sessionId.startsWith('pending-');
      const level = c.allowBypass ? 'skip-permissions' : 'default';
      const id = launchIdentity('agy', pending ? undefined : c.sessionId, { agyLevel: level });
      // A new session launches under `pending-<uuid>` until agy answers `session/new`; a restore names agy's own id.
      if (pending) expect(id.sessionId).toMatch(new RegExp(`^pending-${UUID}$`));
      else expect(id.sessionId).toBe(c.sessionId);
      // Never `resume`: agy loads its session over its protocol.
      expect(id.resume).toBe(false);
      expect(id.allowBypass).toBe(c.allowBypass);
      expect(c.argv.includes(SKIP_FLAG)).toBe(id.allowBypass);
      expect(c.argv[0]).toBe('acp');
    });
  }

  it('only Skip permissions sends allowBypass', () => {
    for (const level of AGY_LEVELS) {
      expect(launchIdentity('agy', undefined, { agyLevel: level }).allowBypass).toBe(level === 'skip-permissions');
    }
    expect(launchIdentity('agy', undefined, {}).allowBypass).toBe(false);
  });

  it('refuses every session id the Go side refuses', () => {
    for (const bad of refusedSessionIds) expect(() => launchIdentity('agy', bad, { agyLevel: 'default' })).toThrow(/not an Antigravity session id/);
  });
});
