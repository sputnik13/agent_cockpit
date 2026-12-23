// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { trustArgs } from './trust';

// The remote helper's broker builds `codex app-server`'s argument list itself from typed
// fields (remote-helper/agent_spec.go, codexArgv) and takes no argument from the host.
// This pins that list against what the adapter builds with `trustArgs`, so a change to
// the trust override form fails here instead of drifting; the Go side reads the same file.
const FIXTURE = join(process.cwd(), 'src/shared/agent/fixtures/codex-broker-argv.json');
const { cases } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: Array<{ name: string; keys: string[]; level: 'trusted' | 'untrusted' | ''; argv: string[] }>;
};

describe('the broker codex argv equals the adapter', () => {
  for (const c of cases) {
    it(c.name, () => {
      const adapter = ['app-server', ...(c.keys.length > 0 ? trustArgs(c.keys, c.level as 'trusted' | 'untrusted') : [])];
      expect(adapter).toEqual(c.argv);
    });
  }
});
