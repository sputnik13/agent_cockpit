import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { firstLineVersion } from './versionProbe';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fake(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'vprobe-'));
  dirs.push(dir);
  const p = join(dir, 'fakebin');
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

describe('firstLineVersion', () => {
  it('keeps only the first line of the trimmed output', async () => {
    expect(await firstLineVersion(fake('printf "\\n 1.2.3\\nbanner\\n"'))).toBe('1.2.3');
  });
  it('is empty for no output', async () => {
    expect(await firstLineVersion(fake('exit 0'))).toBe('');
  });
  it('rejects when the binary fails', async () => {
    await expect(firstLineVersion(fake('exit 3'))).rejects.toBeTruthy();
  });
});
