import { describe, it, expect, afterEach } from 'vitest';
import { tokenizeLines, __resetHighlighterForTest } from './highlighter';
import { SUPPORTED_LANGS, type LangId } from './languages';

afterEach(__resetHighlighterForTest);

// A trivial but real snippet per language — enough for the grammar to load and
// emit tokens. This doubles as a registry-completeness guard: every advertised
// language must have a resolvable, loadable grammar (FR6).
const SNIPPETS: Record<LangId, string> = {
  typescript: 'const x: number = 1;',
  javascript: 'const x = 1;',
  java: 'class A { int x = 1; }',
  python: 'x = 1',
  rust: 'fn main() { let x = 1; }',
  go: 'package main\nfunc main() { x := 1 }',
  html: '<div class="a">hi</div>',
  css: '.a { color: red; }',
  json: '{ "a": 1, "b": [true, null] }',
  yaml: 'key: value\nlist:\n  - a\n  - b',
  shellscript: 'echo "$HOME"\nfor f in *; do :; done',
};

describe('tokenizeLines', () => {
  it('tokenizes a TypeScript sample into per-line colored tokens', async () => {
    const r = await tokenizeLines('const x = 1;\nfoo();', 'typescript');
    expect(r.lines).toHaveLength(2);
    expect(r.lines.flat().some((t) => t.color)).toBe(true);
    // Round-trips the source.
    expect(r.lines.map((l) => l.map((t) => t.content).join('')).join('\n')).toBe(
      'const x = 1;\nfoo();',
    );
  });

  it("colours tokens with the scheme's CSS variables, so one tokenization serves every scheme", async () => {
    const r = await tokenizeLines('// note\nconst s = "a"; function f() { return 42; }', 'typescript');
    const colors = new Set(r.lines.flat().map((t) => t.color));
    for (const c of colors) expect(c, String(c)).toMatch(/^var\(--(syn-[a-z]+|color-fg(-strong)?)\)$/);
    for (const role of ['comment', 'keyword', 'string', 'number', 'function']) {
      expect([...colors], role).toContain(`var(--syn-${role})`);
    }
    expect(r.fg).toBe('var(--color-fg)');
    expect(r.bg).toBe('var(--color-bg)');
  });

  it.each(SUPPORTED_LANGS)('loads and tokenizes the %s grammar', async (lang) => {
    const r = await tokenizeLines(SNIPPETS[lang], lang);
    expect(r.lines.length).toBeGreaterThan(0);
    expect(r.lines.flat().some((t) => t.color)).toBe(true);
  });

  it('content-addressed cache: same (code, lang) returns the cached result', async () => {
    __resetHighlighterForTest();
    const first = await tokenizeLines('const x = 1;', 'typescript');
    const second = await tokenizeLines('const x = 1;', 'typescript');
    // Same object identity ⇒ served from cache, not re-tokenized.
    expect(second).toBe(first);
    // Different content recomputes (distinct object).
    const other = await tokenizeLines('const y = 2;', 'typescript');
    expect(other).not.toBe(first);
    // The reset clears the cache, so the same input recomputes a fresh object.
    __resetHighlighterForTest();
    const afterReset = await tokenizeLines('const x = 1;', 'typescript');
    expect(afterReset).not.toBe(first);
  });
});
