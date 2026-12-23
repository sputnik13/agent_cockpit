/**
 * Guards the UI foundations (docs/design/ui-ux-revamp.md, Foundations) across the
 * renderer source: the five-size type scale (nothing under 10px), the three
 * corner radii, and no fixed white/black colours or emoji in place of tokens and
 * icons. Code and terminal text sized from the user's font setting
 * (`var(--mono-size)`, em) is outside the scale and not matched here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const files = sources(root).map((p) => ({
  path: relative(root, p),
  text: readFileSync(p, 'utf8'),
}));

/** Every match of `re` across the renderer, as `file: match`. */
function offenders(re: RegExp, keep: (m: RegExpMatchArray) => boolean = () => true): string[] {
  const hits: string[] = [];
  for (const f of files)
    for (const m of f.text.matchAll(re)) if (keep(m)) hits.push(`${f.path}: ${m[0]}`);
  return hits;
}

const TYPE_SCALE = new Set([10, 11, 12, 13, 15]);
const offScale = (m: RegExpMatchArray) => !TYPE_SCALE.has(Number(m[1]));

describe('UI foundations', () => {
  it('uses only the type scale (10, 11, 12, 13, 15px)', () => {
    expect(offenders(/\btext-\[(\d+(?:\.\d+)?)px\]/g, offScale)).toEqual([]);
    expect(offenders(/fontSize:\s*(\d+(?:\.\d+)?)\b/g, offScale)).toEqual([]);
    expect(offenders(/font-size:\s*(\d+(?:\.\d+)?)px/g, offScale)).toEqual([]);
    // Tailwind's named sizes other than text-xs (12px) fall off the scale.
    expect(offenders(/(?<![\w@-])text-(sm|base|lg|[2-9]?xl)\b/g)).toEqual([]);
  });

  it('pins the rem-based tokens it relies on to px (the root font size is 13px)', () => {
    const css = files.find((f) => f.path === 'styles.css')!.text;
    const theme = css.slice(css.indexOf('@theme {'), css.indexOf('}', css.indexOf('@theme {')));
    expect(theme).toMatch(/--text-xs:\s*12px;/);
    expect(theme).toMatch(/--radius-sm:\s*3px;/);
    expect(theme).toMatch(/--radius:\s*5px;/);
    expect(theme).toMatch(/--radius-lg:\s*8px;/);
  });

  it('draws one focus ring: a 2px focus-colour outline, 1px outside (inset on rows and tabs)', () => {
    const css = files.find((f) => f.path === 'styles.css')!.text;
    for (const [name, offset] of [
      ['focus-ring', '1px'],
      ['focus-ring-inset', '-2px'],
    ] as const) {
      const start = css.indexOf(`@utility ${name} {`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      const body = css.slice(start, css.indexOf('\n}', start)).replace(/\s+/g, ' ');
      expect(body, name).toContain('&:focus-visible {');
      expect(body, name).toContain('outline: 2px solid var(--color-focus);');
      expect(body, name).toContain(`outline-offset: ${offset};`);
      expect(body, name).not.toMatch(/outline:\s*(none|0)\b/);
    }
  });

  it('uses only the three radii (rounded-sm 3px, rounded 5px, rounded-lg 8px) and full round', () => {
    expect(offenders(/\brounded(?:-[trblse]{1,2})?-(xs|md|xl|[2-4]xl)\b/g)).toEqual([]);
  });

  it('draws text and fills from tokens, not fixed white or black', () => {
    expect(offenders(/\b(?:text|bg|border)-(?:white|black)\b/g)).toEqual([]);
  });

  it('uses the shared icon set instead of emoji', () => {
    expect(offenders(/[\u{1F300}-\u{1FAFF}\u{2699}\u{26F6}]/gu)).toEqual([]);
  });
});
