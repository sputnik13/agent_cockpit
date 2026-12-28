import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SETUP_TOOLS } from '@shared/setupCheck';
import { findExecutable, pathDirs, runSetupCheck } from './setupCheck';

let root: string;

function tool(dir: string, name: string, mode = 0o755): string {
  mkdirSync(dir, { recursive: true });
  const full = join(dir, name);
  writeFileSync(full, '#!/bin/sh\nexit 0\n');
  chmodSync(full, mode);
  return full;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'setup-check-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('findExecutable', () => {
  it('returns the first executable file on the PATH, in PATH order', () => {
    const a = join(root, 'a');
    const b = join(root, 'b');
    tool(b, 'git');
    const first = tool(a, 'git');
    expect(findExecutable('git', { PATH: `${a}:${b}` })).toBe(first);
  });

  it('skips a file that is not executable and a directory of the same name', () => {
    const a = join(root, 'a');
    const b = join(root, 'b');
    const c = join(root, 'c');
    tool(a, 'br', 0o644);
    mkdirSync(join(b, 'br'), { recursive: true });
    const real = tool(c, 'br');
    expect(findExecutable('br', { PATH: `${a}:${b}:${c}` })).toBe(real);
  });

  it('is null when no PATH directory holds it, or when PATH is empty', () => {
    tool(join(root, 'a'), 'git');
    expect(findExecutable('codex', { PATH: join(root, 'a') })).toBeNull();
    expect(findExecutable('git', {})).toBeNull();
  });
});

describe('runSetupCheck', () => {
  it('reports every tool in order, with its path or null, and the PATH size', () => {
    const bin = join(root, 'bin');
    const git = tool(bin, 'git');
    const pi = tool(bin, 'pi');
    const result = runSetupCheck({ PATH: `${bin}::${join(root, 'none')}` });
    expect(result.tools.map((t) => t.name)).toEqual([...SETUP_TOOLS]);
    // Terminals need no tool of their own (Cockpit mux ships with the app): only these are checked.
    expect([...SETUP_TOOLS]).toEqual(['git', 'br', 'claude', 'codex', 'pi']);
    expect(Object.fromEntries(result.tools.map((t) => [t.name, t.path]))).toEqual({
      git,
      br: null,
      claude: null,
      codex: null,
      pi,
    });
    expect(result.pathDirs).toBe(2);
    expect(pathDirs({ PATH: 'x::y:' })).toEqual(['x', 'y']);
  });
});
