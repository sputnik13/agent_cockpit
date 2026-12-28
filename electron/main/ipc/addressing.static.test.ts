/**
 * T20 (static half): the source cannot regain an ambient read without failing here.
 *
 * 1. The ESLint rule (eslint.config.js, `no-restricted-syntax`) flags the name the old ambient resolver had in every
 *    file, `electron/main/ipc/index.ts` included, through the repo's real config; and no file under `electron/`
 *    holds that name at all.
 * 2. `electron/main/ipc/index.ts` never reads the active project and reads no on-screen marker; its resolvers take a
 *    required id.
 * 3. The IPC contract names no optional project on any provider, Download, terminal or mux topology call, and the
 *    renderer API's only optional projects are the two consent calls (absent = this computer, a scope, not the
 *    active project).
 * 4. Callers outside the typechecked projects pass the project, and only the navigation modules read which project
 *    is active.
 * 5. No ambient form exists anywhere, in either tree: no on-screen marker or on-screen command in main, the preload,
 *    the shared contract, the renderer, the e2e tests or the scripts (only `addressing.test.ts` sends the marker, to
 *    prove main refuses it), and the preload bridge exposes exactly the groups of the renderer API.
 * The main half is `addressing.test.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** The source with comments blanked out (strings kept), so prose that names a symbol never counts as a use. */
function code(rel: string): string {
  return read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

/** The banned name, spelled in two parts so this file does not hold it either. */
const BANNED = ['active', 'Provider'].join('');

describe('the ambient resolver lint rule', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const SAMPLE = `export function f(${BANNED}: () => number): number {\n  return ${BANNED}();\n}\n`;

  it('flags the name in every file, the IPC entry included', async () => {
    for (const filePath of [
      'electron/main/ipc/index.ts',
      'electron/main/providers/sample.ts',
      'src/renderer/sample.tsx',
      'electron/main/ipc/other.ts',
    ]) {
      const [res] = await eslint.lintText(SAMPLE, { filePath: join(ROOT, filePath) });
      const hits = res!.messages.filter((m) => m.ruleId === 'no-restricted-syntax' && /ambient resolver/.test(m.message));
      expect(hits.length, filePath).toBe(2);
      expect(hits.every((m) => m.severity === 2), filePath).toBe(true);
    }
  }, 30_000);

  it('no file under electron/ holds the name, in code, comment or test', () => {
    const holders = sources('electron', /\.(ts|tsx|mjs|js|cjs)$/, true).filter((f) => read(f).includes(BANNED));
    expect(holders).toEqual([]);
  });
});

describe('main resolves no project ambiently', () => {
  const src = code('electron/main/ipc/index.ts');

  it('the IPC entry never reads the active project', () => {
    expect(count(src, /\.getActive\(/g)).toBe(0);
    expect(count(src, /activeProjectId\(/g)).toBe(0);
    // The one read of the active project is `projects:get-active` (navigation), through `activeOrRestore`; a second
    // call site would be an ambient fallback (`req?.projectId ?? (await activeOrRestore(...))`). The persisted
    // active id is passed to it, never read.
    expect(count(src, /\bactiveOrRestore\(/g)).toBe(1);
    expect(src).toMatch(/ipcMain\.handle\(Channels\.projectsGetActive, async \(\) => \(\{\s*id: await activeOrRestore\(\{/);
    expect(count(src, /\bgetActiveProjectId\s*\(/g)).toBe(0);
    expect(count(src, /\bgetActiveProjectId\b/g)).toBe(2); // its import and the one argument
  });

  it('the resolvers take a required id', () => {
    expect(src).toMatch(/function providerFor\(projectId: string\)/);
    expect(src).toMatch(/function terminalProviderFor\(scopeId: string\)/);
    expect(src).not.toMatch(/function (providerFor|terminalProviderFor|readsFor)\(\w+\?/);
    expect(src).not.toMatch(/(providerFor|terminalProviderFor)\(req\?\.(projectId|scopeId)\)/);
  });

  it('no channel reads an on-screen marker', () => {
    expect(src).not.toMatch(/onScreen/i);
  });
});

describe('the IPC contract names every project', () => {
  it('no provider, Download, terminal or mux topology request has an optional project', () => {
    const src = code('src/shared/ipc/channels.ts');
    // Each contract entry runs from its `[Channels.x]:` line to the next one.
    const entries = src.split(/\n(?= {2}\[Channels\.)/).filter((e) =>
      /^ {2}\[Channels\.(provider\w+|filesSaveAs|terminal\w+|muxTopologyList)\]:/.test(e),
    );
    expect(entries.length).toBeGreaterThan(30);
    const optional = entries.filter((e) => /projectId\?:/.test(e)).map((e) => e.trim().split(':')[0]);
    // A ReadAddress's location arm carries an optional projectId by design; it is spelled only in ReadAddress.
    expect(optional).toEqual([]);
    // A read or Download names a project OR a location: never neither.
    expect(src).toMatch(/export type ReadAddress =\s*\|?\s*\{ projectId: string; location\?: undefined \}\s*\| \{ location: LocationAddress; projectId\?: string \};/);
  });

  it("the renderer API's only optional projects are the consent calls", () => {
    const lines = code('src/shared/ipc/api.ts')
      .split('\n')
      .filter((l) => /projectId\?:/.test(l));
    expect(lines.map((l) => l.trim().split('(')[0])).toEqual(['consentCheck', 'consentRecord']);
  });
});

describe('no ambient form anywhere (both trees)', () => {
  // The marker and the on-screen command of the removed ambient form, as identifiers in code (comments blanked).
  const AMBIENT = /\bonScreen\b|\bcommandOnScreen\b|\bON_SCREEN\b|\bonScreenControl\b/;
  const REFUSAL_TEST = 'electron/main/ipc/addressing.test.ts';
  const SELF = 'electron/main/ipc/addressing.static.test.ts';

  it('no file in main, preload, shared, renderer, e2e or scripts names it; only the refusal test sends it', () => {
    const files = [
      ...sources('electron', /\.(ts|tsx|mjs|js|cjs)$/, true),
      ...sources('src', /\.(ts|tsx|mjs|js|cjs)$/, true),
      ...sources('tests', /\.(ts|tsx|mjs|js|cjs)$/, true),
      ...sources('scripts', /\.(ts|tsx|mjs|js|cjs)$/, true),
    ];
    expect(files).toContain('electron/preload/index.ts');
    expect(files).toContain('src/shared/ipc/channels.ts');
    // This file names the marker only in the patterns that look for it.
    const holders = files.filter((f) => f !== REFUSAL_TEST && f !== SELF && AMBIENT.test(code(f)));
    expect(holders).toEqual([]);
    // The refusal test still feeds the marker, so main's refusal of it stays pinned.
    expect(count(code(REFUSAL_TEST), /onScreen: true/g)).toBeGreaterThan(0);
  });

  it('the preload bridge exposes exactly the groups of the renderer API', () => {
    const groupsOf = (text: string, indent: number): string[] =>
      [...text.matchAll(new RegExp(`^ {${indent}}(\\w+): \\{`, 'gm'))].map((m) => m[1]!).sort();
    const api = code('src/shared/ipc/api.ts');
    const apiBody = api.slice(api.search(/^export interface RendererApi \{/m));
    const apiGroups = groupsOf(apiBody.slice(0, apiBody.search(/^\}/m)), 2);
    const preload = code('electron/preload/index.ts');
    const bridgeStart = preload.search(/^const api: RendererApi = \{/m);
    expect(bridgeStart).toBeGreaterThan(-1);
    const bridge = preload.slice(bridgeStart, bridgeStart + preload.slice(bridgeStart).search(/^\};/m));
    expect(apiGroups.length).toBeGreaterThan(10);
    expect(groupsOf(bridge, 2)).toEqual(apiGroups);
  });
});

/** Every source file under `dir` with one of `exts`, repo-relative; test files only when `tests`. */
function sources(dir: string, exts: RegExp, tests = false): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const ent of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const next = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules' && ent.name !== 'dist' && ent.name !== 'out') walk(next);
      } else if (exts.test(ent.name) && (tests || !/\.test\.tsx?$/.test(ent.name))) out.push(next);
    }
  };
  walk(dir);
  return out.sort();
}

/** The text between the `(` at `open` and its matching `)`, skipping strings and template literals. */
function parenBody(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced parentheses at ${open}`);
}

/** Top-level comma-separated parts of an argument or parameter list (empty list: none). */
function topLevelParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < body.length && body[i] !== ch; i++) if (body[i] === '\\') i++;
      continue;
    }
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch) && !(ch === '>' && body[i - 1] === '=')) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** The addressed groups of the renderer API. */
const ADDRESSED_GROUPS = ['provider', 'files', 'terminal', 'muxSessions'] as const;

/** For each addressed renderer API method, the index of its required `projectId` parameter. */
function requiredProjectIndex(): Map<string, number> {
  const api = code('src/shared/ipc/api.ts');
  const out = new Map<string, number>();
  for (const group of ADDRESSED_GROUPS) {
    const start = api.search(new RegExp(`^ {2}${group}: \\{`, 'm'));
    expect(start, group).toBeGreaterThan(-1);
    const block = api.slice(start, api.indexOf('\n  };', start));
    for (const m of block.matchAll(/^ {4}(\w+)\(/gm)) {
      const params = topLevelParts(parenBody(block, m.index! + m[0].length - 1));
      const at = params.findIndex((p) => /^projectId: string$/.test(p));
      if (at >= 0) out.set(`${group}.${m[1]}`, at);
    }
  }
  return out;
}

describe('callers outside the typechecked projects name their project', () => {
  // tests/e2e and scripts are in no tsconfig (they carry unrelated type errors), so a call that
  // drops a now-required project would only fail at run time, as main's refusal.
  it('derives the required positions from the API', () => {
    const at = requiredProjectIndex();
    expect(at.get('muxSessions.topology')).toBe(0);
    expect(at.get('terminal.list')).toBe(0);
    expect(at.get('terminal.write')).toBe(3);
    expect(at.get('provider.readFile')).toBe(2);
  });

  it('every e2e and script call passes the project', () => {
    const at = requiredProjectIndex();
    const call = new RegExp(`\\bapi\\.(${ADDRESSED_GROUPS.join('|')})\\.(\\w+)\\(`, 'g');
    const bad: string[] = [];
    for (const file of [...sources('tests', /\.(ts|mjs|js|cjs)$/), ...sources('scripts', /\.(ts|mjs|js|cjs)$/)]) {
      const text = code(file);
      for (const m of text.matchAll(call)) {
        const need = at.get(`${m[1]}.${m[2]}`);
        if (need === undefined) continue;
        const args = topLevelParts(parenBody(text, m.index! + m[0].length - 1));
        if (args.length <= need) {
          const line = text.slice(0, m.index).split('\n').length;
          bad.push(`${file}:${line} ${m[1]}.${m[2]} (${args.length} args, project at ${need})`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('main reads the active project only where it means navigation', () => {
  it('only the listed modules call getActive() or activeProjectId()', () => {
    const callers = sources('electron', /\.ts$/).filter((f) => /\.(getActive|activeProjectId)\(/.test(code(f)));
    // activeRestore and the reaper read which project is shown (navigation); sessionManager.ts defines
    // `activeProjectId()` and no longer has a `getActive()` that hands out the active provider.
    expect(callers).toEqual(['electron/main/providers/activeRestore.ts', 'electron/main/providers/sessionReaper.ts']);
    expect(count(code('electron/main/providers/sessionManager.ts'), /\.(getActive|activeProjectId)\(/g)).toBe(0);
    expect(code('electron/main/providers/sessionManager.ts')).not.toMatch(/\bgetActive\s*\(/);
  });
});
