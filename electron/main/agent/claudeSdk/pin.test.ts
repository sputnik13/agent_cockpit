// @vitest-environment node
/**
 * The pinned SDK (`pin.json`) is the build-time devDependency: same version as `package.json`, the integrity
 * `package-lock.json` records for its tarball, and about the size the installed package has. Read from files only (no
 * network): a version bump that misses one of them fails here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPin, CLAUDE_SDK_PACKAGE, CLAUDE_SDK_PIN, metadataUrl, NPM_REGISTRY, tarballUrl } from './pin';

const repo = process.cwd();
const json = (p: string): Record<string, unknown> => JSON.parse(readFileSync(join(repo, p), 'utf8')) as Record<string, unknown>;

function sizeOf(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? sizeOf(p) : st.size;
  }
  return total;
}

describe('the pinned Claude Agent SDK', () => {
  it('is the devDependency version, never a runtime dependency', () => {
    const pkg = json('package.json') as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.devDependencies[CLAUDE_SDK_PACKAGE]).toBe(CLAUDE_SDK_PIN.version);
    expect(pkg.dependencies[CLAUDE_SDK_PACKAGE]).toBeUndefined();
  });

  it("carries the lockfile's integrity for that version's tarball", () => {
    const lock = json('package-lock.json') as { packages: Record<string, { version?: string; integrity?: string; resolved?: string; dev?: boolean }> };
    const entry = lock.packages[`node_modules/${CLAUDE_SDK_PACKAGE}`]!;
    expect(entry.version).toBe(CLAUDE_SDK_PIN.version);
    expect(entry.integrity).toBe(CLAUDE_SDK_PIN.integrity);
    expect(entry.dev).toBe(true);
    expect(entry.resolved).toBe(tarballUrl(NPM_REGISTRY, CLAUDE_SDK_PIN.version));
  });

  it('names about the size of the installed package (within 10%)', () => {
    const actual = sizeOf(join(repo, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'));
    expect(Math.abs(actual - CLAUDE_SDK_PIN.unpackedBytes) / actual).toBeLessThan(0.1);
  });

  it('fetches only from the public registry, by URLs built here', () => {
    expect(NPM_REGISTRY).toBe('https://registry.npmjs.org');
    expect(metadataUrl(NPM_REGISTRY, '1.2.3')).toBe('https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/1.2.3');
    expect(tarballUrl(NPM_REGISTRY, '1.2.3')).toBe('https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-1.2.3.tgz');
  });

  it('refuses a malformed pin at load', () => {
    const ok = { version: '1.2.3', integrity: CLAUDE_SDK_PIN.integrity, unpackedBytes: 1 };
    expect(checkPin(ok)).toEqual(ok);
    expect(() => checkPin({ ...ok, version: '1.2' })).toThrow('version');
    expect(() => checkPin({ ...ok, integrity: 'sha1-abc' })).toThrow('integrity');
    expect(() => checkPin({ ...ok, unpackedBytes: 0 })).toThrow('unpackedBytes');
    expect(() => checkPin(null)).toThrow();
  });
});
