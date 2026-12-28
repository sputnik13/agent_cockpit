/** The one-line text field class has a single definition (`addressFieldClass`): no dialog keeps its own copy. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) && !/\.test\./.test(n) ? [p] : [];
  });
const CLASS = 'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';

describe('the shared text field class', () => {
  it('is spelled out in exactly one file', () => {
    const holders = walk(ROOT).filter((f) => readFileSync(f, 'utf8').includes(CLASS));
    expect(holders.map((f) => f.slice(ROOT.length + 1))).toEqual(['hosts/AddressFields.tsx']);
  });
});
