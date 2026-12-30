// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listHarnessSessions, probeHarnesses } from './harnessInfo';

let dir: string;
let path: string | undefined;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'chi-'));
  path = process.env.PATH;
  process.env.PATH = dir; // no claude, no codex
});
afterAll(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

describe('harness probe and listing without a host process', () => {
  it('reports every harness, unavailable when its binary is missing, and does not hang', async () => {
    const found = await probeHarnesses();
    expect(Object.keys(found).sort()).toEqual(['agy', 'claude', 'codex', 'grok', 'pi']);
    expect(found.codex.available).toBe(false);
  });

  it('lists nothing for a directory with no sessions or a harness that cannot list', async () => {
    expect(await listHarnessSessions('codex', dir)).toEqual([]);
  });
});
