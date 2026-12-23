/**
 * T20 (static half): the source cannot regain an ambient read without failing here.
 *
 * 1. The ESLint rule (eslint.config.js, `no-restricted-syntax` on `activeProvider`) flags the name in any file but
 *    `electron/main/ipc/index.ts`, through the repo's real config.
 * 2. In that file `activeProvider()` has one caller (`onScreenControl`), `sessionManager.getActive()` is read only
 *    inside `activeProvider`, and the project resolvers take a required id.
 * 3. The IPC contract names no optional project on any provider, Download, terminal, mux topology or tmux control
 *    call, and the renderer API's only optional projects are the two consent calls (absent = this computer, a
 *    scope, not the active project).
 * 4. The on-screen marker is sent only by the preload's `commandOnScreen`, and only the files that hold a
 *    single-shot user action on the terminal on screen call it.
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

describe('the activeProvider lint rule', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const SAMPLE = 'export function f(activeProvider: () => number): number {\n  return activeProvider();\n}\n';

  it('flags the name in any other file', async () => {
    for (const filePath of ['electron/main/providers/sample.ts', 'src/renderer/sample.tsx', 'electron/main/ipc/other.ts']) {
      const [res] = await eslint.lintText(SAMPLE, { filePath: join(ROOT, filePath) });
      const hits = res!.messages.filter((m) => m.ruleId === 'no-restricted-syntax' && /activeProvider/.test(m.message));
      expect(hits.length, filePath).toBeGreaterThan(0);
      expect(hits.every((m) => m.severity === 2), filePath).toBe(true);
    }
  });

  it('allows it in its one defining file', async () => {
    const [res] = await eslint.lintText(SAMPLE, { filePath: join(ROOT, 'electron/main/ipc/index.ts') });
    expect(res!.messages.filter((m) => /activeProvider/.test(m.message))).toEqual([]);
  });
});

describe('main resolves no project ambiently', () => {
  const src = code('electron/main/ipc/index.ts');

  it('activeProvider() is defined once and called once, by onScreenControl', () => {
    expect(count(src, /function activeProvider\(/g)).toBe(1);
    expect(count(src, /activeProvider\(\)/g)).toBe(2); // the definition's `activeProvider()` and the one call
    expect(src).toMatch(/function onScreenControl\(\): \{[^}]*\} \{\s*return controlOf\(activeProvider\(\)\);/);
  });

  it('the active project is read only inside activeProvider', () => {
    expect(count(src, /\.getActive\(/g)).toBe(1);
    expect(src).toMatch(/function activeProvider\(\): WorkspaceProvider \{\s*const p = sessionManager\.getActive\(\);/);
    expect(count(src, /activeProjectId\(/g)).toBe(0);
  });

  it('the resolvers take a required id', () => {
    expect(src).toMatch(/function providerFor\(projectId: string\)/);
    expect(src).toMatch(/function terminalProviderFor\(scopeId: string\)/);
    expect(src).toMatch(/function activeControl\(targetProjectId: string\)/);
    expect(src).not.toMatch(/function (providerFor|terminalProviderFor|activeControl)\(\w+\?/);
    expect(src).not.toMatch(/(providerFor|terminalProviderFor|activeControl)\(req\?\.projectId\)/);
  });

  it('only the tmux command channel reads the on-screen marker', () => {
    expect(count(src, /onScreen === true/g)).toBe(1);
    expect(count(src, /onScreenControl\(\)/g)).toBe(2); // definition and the tmux command handler
  });
});

describe('the IPC contract names every project', () => {
  it('no provider, Download, terminal, mux topology or tmux control request has an optional project', () => {
    const src = code('src/shared/ipc/channels.ts');
    // Each contract entry runs from its `[Channels.x]:` line to the next one.
    const entries = src.split(/\n(?= {2}\[Channels\.)/).filter((e) =>
      /^ {2}\[Channels\.(provider\w+|filesSaveAs|terminal\w+|muxTopologyList|tmuxControl\w+)\]:/.test(e),
    );
    expect(entries.length).toBeGreaterThan(40);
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

/** Every non-test source file under `dir` with one of `exts`, repo-relative. */
function sources(dir: string, exts: RegExp): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const ent of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const next = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules' && ent.name !== 'dist' && ent.name !== 'out') walk(next);
      } else if (exts.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) out.push(next);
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

/** For each addressed renderer API method, the index of its required `projectId` parameter. */
function requiredProjectIndex(): Map<string, number> {
  const api = code('src/shared/ipc/api.ts');
  const out = new Map<string, number>();
  for (const group of ['provider', 'files', 'terminal', 'tmuxControl', 'muxSessions']) {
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
    expect(at.get('tmuxControl.command')).toBe(1);
    expect(at.get('provider.readFile')).toBe(2);
    expect(at.has('tmuxControl.commandOnScreen')).toBe(false);
  });

  it('every e2e and script call passes the project', () => {
    const at = requiredProjectIndex();
    const bad: string[] = [];
    for (const file of [...sources('tests', /\.(ts|mjs|js|cjs)$/), ...sources('scripts', /\.(ts|mjs|js|cjs)$/)]) {
      const text = code(file);
      for (const m of text.matchAll(/\bapi\.(provider|files|terminal|tmuxControl|muxSessions)\.(\w+)\(/g)) {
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
    // activeRestore and the reaper read which project is shown (navigation), ipc/index.ts only
    // inside activeProvider(); sessionManager.ts defines both.
    expect(callers).toEqual([
      'electron/main/ipc/index.ts',
      'electron/main/providers/activeRestore.ts',
      'electron/main/providers/sessionReaper.ts',
    ]);
    expect(count(code('electron/main/providers/sessionManager.ts'), /\.(getActive|activeProjectId)\(/g)).toBe(0);
  });
});

describe('the one on-screen seam', () => {
  it('only the preload sends the marker', () => {
    expect(count(code('electron/preload/index.ts'), /onScreen: true/g)).toBe(1);
    expect(code('electron/preload/index.ts')).toMatch(
      /commandOnScreen: \(args\) =>\s*invoke<[^>]*>\(Channels\.tmuxControlCommand, \{ args, onScreen: true \}\)/,
    );
  });

  it('only the single-shot user-action files call commandOnScreen', () => {
    const files = sources('src', /\.tsx?$/)
      .concat(sources('electron', /\.tsx?$/))
      .filter((f) => /commandOnScreen\(/.test(code(f)));
    expect(files.sort()).toEqual([
      'src/renderer/tmux/ControlTerminalPanel.tsx',
      'src/renderer/tmux/PaneXterm.tsx',
      'src/renderer/tmux/controlSession.ts',
      'src/renderer/tmux/tmuxStore.ts',
      'src/shared/ipc/api.ts',
    ]);
  });

  it('the store and the session module reach the seam at one point each', () => {
    const store = code('src/renderer/tmux/tmuxStore.ts');
    expect(count(store, /commandOnScreen\(/g)).toBe(1);
    expect(store).toMatch(/commandOnScreen: \(args\) => agentCockpit\.tmuxControl\.commandOnScreen\(args\),/);
    const session = code('src/renderer/tmux/controlSession.ts');
    expect(count(session, /commandOnScreen\(/g)).toBe(1);
    expect(session).toMatch(
      /function commandAt\(target: TmuxTarget, args: string\)[^{]*\{\s*return target === ON_SCREEN \? store\(\)\.commandOnScreen\(args\) : store\(\)\.command\(args, target\);/,
    );
  });

  it('ON_SCREEN is chosen only by the panel, for the + button and Cmd+T', () => {
    // controlSession.ts names it only to define it and to test for it in commandAt: nothing
    // reachable from acquireControlSession, ensureWindows, syncFromTmux, restoreActiveWindow,
    // hardRecoverTab or the pane registry's acquire() may pass it.
    const session = code('src/renderer/tmux/controlSession.ts');
    expect(count(session, /\bON_SCREEN\b/g)).toBe(3);
    expect(session).toMatch(/export const ON_SCREEN: unique symbol = Symbol\('on-screen'\);/);
    expect(session).toMatch(/export type TmuxTarget = string \| typeof ON_SCREEN;/);
    const users = sources('src', /\.tsx?$/).filter((f) => /\bON_SCREEN\b/.test(code(f)));
    expect(users).toEqual(['src/renderer/tmux/ControlTerminalPanel.tsx', 'src/renderer/tmux/controlSession.ts']);
    const panel = code('src/renderer/tmux/ControlTerminalPanel.tsx');
    const passes = [...panel.matchAll(/createTerminalWindow\(([^)]*ON_SCREEN[^)]*)\)/g)].map((m) => m[1]);
    expect(passes).toEqual(['projectId ?? ON_SCREEN, directory', 'ON_SCREEN']);
    expect(count(panel, /\bON_SCREEN\b/g)).toBe(3); // the import and those two
  });
});
