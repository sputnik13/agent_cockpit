/**
 * The wording rule of projects as names (docs/design/ui-host-project-model.md "Words"): the UI has no "home" and no
 * "other host". A project's stored connection is its **project folder**; a host is named by its name.
 *
 * Static: every string literal, template string and JSX text of the renderer's own source (tests and comments
 * excluded; identifiers, stored keys and channel names are not strings a user reads and are not matched by the
 * phrases below) is checked for the phrases that named the project's stored connection or its counterpart.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * The phrases. "home directory" and "home folder" are an account's own directory on a host (what the location chip
 * calls too broad to watch), not a project's: they are not matched.
 */
export const BANNED: readonly RegExp[] = [
  /\bhome host\b/i,
  /\b(?:its|the|a|their|project[’']s|projects[’']) home\b(?! (?:directory|folder))/i,
  /\bat home\b/i,
  /\bhomed\b/i,
  /\boff[- ]home\b/i,
  /\b(?:an)?other hosts?\b/i,
  /\bdefault place\b/i,
];

/**
 * Text that holds a phrase in another sense, by file and the exact phrase: the Cockpit mux settings say when hosts
 * OTHER THAN THE ONE ON SCREEN receive a setting, which is not a project's stored connection or its counterpart.
 */
const ALLOWED: ReadonlyArray<{ file: string; phrase: RegExp }> = [
  { file: 'settings/settingsCatalog.ts', phrase: /other hosts when they next connect/ },
  { file: 'settings/pages/TerminalPage.tsx', phrase: /The same on every other host, when a project there receives the setting/ },
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'testing' && entry.name !== 'node_modules') out.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** Every text a file could show: its string literals, template string parts and JSX text. Comments are not nodes. */
export function textsOf(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const texts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) texts.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      // Joined with a stand-in for each `${…}`, so a phrase split around a value still reads as one text.
      texts.push([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('…'));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return texts.map((t) => t.replace(/\s+/g, ' '));
}

export function findings(fileName: string, source: string): string[] {
  const rel = fileName.split('\\').join('/');
  return textsOf(fileName, source)
    .filter((text) => BANNED.some((re) => re.test(text)))
    .filter((text) => !ALLOWED.some((a) => rel.endsWith(a.file) && a.phrase.test(text) && !BANNED.some((re) => re.test(text.replace(a.phrase, '')))));
}

describe('the renderer says "project folder" and names hosts: no "home", no "other host"', () => {
  it('no string or JSX text of the renderer source holds one of the phrases', () => {
    const found: string[] = [];
    for (const path of sourceFiles(ROOT)) {
      for (const text of findings(path, readFileSync(path, 'utf8'))) found.push(`${relative(ROOT, path)}: ${text.slice(0, 160)}`);
    }
    expect(found).toEqual([]);
  });

  it('the check sees a string, a template string around a value and JSX text, and not a comment or an identifier', () => {
    const source = [
      '// the home host of a project (a comment)',
      'const homeHostId = hostIdOf(otherHostTerminals);',
      'const a = "Its home is on another host.";',
      'const b = `${n} windows at the home of ${name}`;',
      'const c = <p>Homed on host-b</p>;',
      'const d = "a home directory is too broad to watch";',
      'const e = "the project folder";',
    ].join('\n');
    expect(findings('x.tsx', source)).toEqual(['Its home is on another host.', '… windows at the home of …', 'Homed on host-b']);
  });

  it('an allowed text is allowed only in its own file and only for its own phrase', () => {
    const text = 'const d = "other hosts when they next connect";';
    expect(findings('settings/settingsCatalog.ts', text)).toEqual([]);
    expect(findings('shell/ProjectTabs.tsx', text)).toEqual(['other hosts when they next connect']);
    expect(findings('settings/settingsCatalog.ts', 'const d = "other hosts when they next connect, at its home";')).toHaveLength(1);
  });
});
