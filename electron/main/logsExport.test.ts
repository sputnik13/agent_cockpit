import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_EXPORT_NAME, MAX_EXPORT_CHARS, safeExportName, writeExport } from './logsExport';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ac-logs-export-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeExport', () => {
  it('refuses text over the cap and writes nothing', async () => {
    const dest = join(dir, 'out.log');
    await expect(writeExport(dest, 'x'.repeat(11), 10)).rejects.toThrow(/too large/);
    expect(existsSync(dest)).toBe(false);
    await writeExport(dest, 'x'.repeat(10), 10);
    expect(readFileSync(dest, 'utf8')).toBe('x'.repeat(10));
  });

  it('the cap is far above 20,000 entries at their bounds', () => {
    expect(MAX_EXPORT_CHARS).toBeGreaterThan(20_000 * 12_000);
  });
});

describe('safeExportName', () => {
  it('keeps a plain name and drops directories, reserved characters and leading dots', () => {
    expect(safeExportName('agent-cockpit-logs-20261219-1047.log')).toBe('agent-cockpit-logs-20261219-1047.log');
    expect(safeExportName('C:\\Users\\x\\..\\a?b.log')).toBe('a-b.log');
    expect(safeExportName('.hidden.log')).toBe('hidden.log');
    expect(safeExportName('')).toBe(DEFAULT_EXPORT_NAME);
  });
});
