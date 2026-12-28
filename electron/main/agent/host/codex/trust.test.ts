import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { findRejection } from './trust';

describe('findRejection case folding', () => {
  it('folds case only where the file system does (darwin); elsewhere another case is another path', () => {
    // Neither path exists, so the on-disk spelling cannot settle the case: only the fold can.
    const base = join(tmpdir(), 'ac-trust-fold-no-such-dir');
    const cwd = join(base, 'MyProject');
    const key = join(base, 'myproject');
    const got = findRejection(cwd, { [key]: { trust_level: 'untrusted' } });
    if (process.platform === 'darwin') expect(got).toBe(key);
    else expect(got).toBeNull();
  });

  it('still matches the same spelling everywhere', () => {
    const cwd = join(tmpdir(), 'ac-trust-fold-no-such-dir', 'Same');
    expect(findRejection(cwd, { [cwd]: { trust_level: 'untrusted' } })).toBe(cwd);
  });
});
