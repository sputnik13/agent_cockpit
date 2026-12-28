/**
 * The leftover gate of the removed terminal backends (docs/TEST_PLAN.md "Terminal Backend Removal Scenarios", T-R1),
 * as a test: in the source trees, the names of the removed multiplexer and of its two backend values appear only in
 * the approved places (`APPROVED` below, rows W1 to W5), and there exactly as often as approved. A new
 * occurrence anywhere else, or one more in an approved file, fails here. Comments count: a comment that describes
 * removed code is a leftover too.
 *
 * The pattern is assembled from parts so this file is not a hit itself. It reads every file git tracks or would
 * track (ignored build output excluded). A tree that is not its own git work tree (an export, or a directory
 * nested in another repository, or git itself failing) is read by walking the gate's paths instead: the gate never
 * skips and never reads another repository's file list. Each approved file also pins which of the names it holds.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');

/** Case-sensitive, as the gate's `git grep -nE` (a case-insensitive pattern also matches `listMuxSessions`). */
const NAMES = [['t', 'mux'], ['T', 'mux'], ['T', 'MUX'], ['control', '-mode'], ['session', '-per-tab']].map((p) => p.join(''));
const LEFTOVER = new RegExp(NAMES.join('|'));
const LEFTOVER_ALL = new RegExp(NAMES.join('|'), 'g');

/** The gate's paths: the source trees and the root config files. */
const GATE_PATHS = [
  'electron',
  'src',
  'scripts',
  'tests',
  'remote-helper',
  'cockpit-mux',
  'bin',
  'eslint.config.js',
  'package.json',
  'electron-builder.yml',
];

/**
 * Each approved file and how many of its lines match. The whitelist row each belongs to:
 * - W1: a harness host must not believe it runs in the terminal the app was started from (the two variables deleted).
 * - W2: older builds' own tests run under the compat harness and still contain the removed code (both blanked).
 * - W3: the agy test tooling's environment refuse-list.
 * - W4: the screenshot driver's one environment scrub.
 * - W5: the persisted values (and retired keys) of older builds that the compatibility and normalizer tests feed.
 */
const APPROVED: Record<string, number> = {
  'electron/main/agent/hostEnv.ts': 2, // W1
  'scripts/compat/previous-build.mjs': 1, // W2
  'scripts/agy-acp-lib.mjs': 1, // W3
  'scripts/test-agy-sandbox-tooling.mjs': 2, // W3
  'scripts/screenshots/isolatedRun.mjs': 1, // W4
  'electron/main/store/testing/step4Fixture.ts': 3, // W5
  'electron/main/config.test.ts': 19, // W5
  'src/shared/settings.test.ts': 5, // W5
};

/** Which of the names each approved file holds (pins the content, not only the count). */
const [LOWER, , UPPER, CONTROL, PER_TAB] = NAMES as [string, string, string, string, string];
const named = (...n: string[]): string[] => [...n].sort();
const APPROVED_NAMES: Record<string, string[]> = {
  'electron/main/agent/hostEnv.ts': named(UPPER),
  'scripts/compat/previous-build.mjs': named(UPPER),
  'scripts/agy-acp-lib.mjs': named(UPPER),
  'scripts/test-agy-sandbox-tooling.mjs': named(UPPER, LOWER),
  'scripts/screenshots/isolatedRun.mjs': named(UPPER),
  'electron/main/store/testing/step4Fixture.ts': named(CONTROL, PER_TAB),
  'electron/main/config.test.ts': named(CONTROL, PER_TAB, LOWER),
  'src/shared/settings.test.ts': named(CONTROL, PER_TAB, LOWER),
};

/** Directories that are never source: dependencies, build output and other worktrees' trees. */
const WALK_SKIP = new Set(['node_modules', 'out', 'dist', '.git', '.worktrees', 'tmp', 'release']);

function walk(rel: string, into: string[]): void {
  let st;
  try {
    st = statSync(join(ROOT, rel));
  } catch {
    return;
  }
  if (st.isFile()) {
    into.push(rel);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(join(ROOT, rel))) {
    if (WALK_SKIP.has(name)) continue;
    walk(`${rel}/${name}`, into);
  }
}

function walkFiles(): string[] {
  const out: string[] = [];
  for (const p of GATE_PATHS) walk(p, out);
  return out;
}

/** The files git lists, only when ROOT is itself the git work tree's top level; null otherwise. */
function gitFiles(): string[] | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (realpathSync(top) !== realpathSync(ROOT)) return null;
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...GATE_PATHS], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter((f) => f.length > 0);
  } catch {
    return null;
  }
}

/** Per file with a hit: the number of matching lines and the distinct names found, sorted. */
function scan(files: string[]): Record<string, { lines: number; names: string[] }> {
  const found: Record<string, { lines: number; names: string[] }> = {};
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, file), 'utf8');
    } catch {
      continue; // listed but gone (a deletion not yet staged)
    }
    const lines = text.split('\n').filter((line) => LEFTOVER.test(line));
    if (lines.length === 0) continue;
    const names = new Set<string>();
    for (const line of lines) for (const m of line.match(LEFTOVER_ALL) ?? []) names.add(m);
    found[file] = { lines: lines.length, names: [...names].sort() };
  }
  return found;
}

const files = gitFiles() ?? walkFiles();

describe('leftover gate (T-R1)', () => {
  it('finds the removed backends only where the whitelist approves, exactly as often, with the approved names', () => {
    const found = scan(files);
    expect(Object.fromEntries(Object.entries(found).map(([f, v]) => [f, v.lines]))).toEqual(APPROVED);
    expect(Object.fromEntries(Object.entries(found).map(([f, v]) => [f, v.names]))).toEqual(APPROVED_NAMES);
  });

  it('reads the trees it gates', () => {
    expect(files.length).toBeGreaterThan(500);
    for (const file of ['electron/main/ipc/index.ts', 'src/shared/ipc/channels.ts', 'remote-helper/main.go']) {
      expect(files, file).toContain(file);
    }
  });
});
