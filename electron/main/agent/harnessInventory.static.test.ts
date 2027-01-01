// @vitest-environment node
/**
 * The "At a glance" matrix of docs/design/agent-harness-inventory.md, read from the document itself, so the
 * harness-versus-cockpit mapping cannot drift in shape from what it claims ("Keeping this current" there):
 *
 * - under "### Matrix" every `|` block is a well-formed table (a header, a delimiter row, rows), every table has
 *   exactly the columns Capability, Claude, Codex, Pi, agy, Grok, Notes, and the tables and their rows are exactly
 *   {@link MATRIX} (so a table deleted, split by a blank line, renamed, or a row added, dropped, renamed, moved or
 *   repeated fails; a deliberate change edits MATRIX with the document), every row having one cell per column;
 * - every harness cell is `<status> <mark>` from the closed sets below, and those sets are exactly the ones the
 *   section's own vocabulary tables define;
 * - a `decided-against` cell's row links its rationale;
 * - every link to an anchor of the document in the section resolves to one of its headings;
 * - every table row that names a version-floor constant states the constant's value in the code, and both the
 *   "Version floors" table and the "Version basis" table name all five.
 *
 * It does not see whether a cell is still true of the code: that is the rule in the document and in CLAUDE.md.
 * Each rule is also run against a broken copy of the document below, so a rule that stops checking fails here.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGY_MIN_VERSION } from '@shared/agent/agy';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';
import { GROK_MIN_VERSION } from '@shared/agent/grok';
import { PI_MIN_VERSION } from '@shared/agent/pi';
import { CODEX_MIN_VERSION } from './host/codex/protocol';

const DOC = readFileSync(
  resolve(__dirname, '../../../docs/design/agent-harness-inventory.md'),
  'utf8',
);

const SECTION = 'At a glance';
const HEADER = ['Capability', 'Claude', 'Codex', 'Pi', 'agy', 'Grok', 'Notes'];
const STATUSES = ['control', 'pane', 'typed', 'plumbing', 'gap', 'n/a', 'decided-against'];
const MARKS = ['T', 'F', 'P', 'L', '-'];
const FLOORS: Record<string, string> = {
  CLAUDE_MIN_VERSION,
  CODEX_MIN_VERSION,
  PI_MIN_VERSION,
  AGY_MIN_VERSION,
  GROK_MIN_VERSION,
};

/**
 * The matrix tables in order, each its label and its capability names in order. Adding, removing, renaming or moving
 * a row (or a table) is a change to this list in the same commit as the document.
 */
const MATRIX: readonly (readonly [string, readonly string[]])[] = [
  [
    'Sessions and history',
    [
      'Start a new session',
    'Named launch profile',
      'Resume an earlier session',
      'Restart, restore after reconnect',
      'Restart in place (`/restart`)',
      'List earlier sessions',
      'History on resume',
      'Fork into a new tab',
      'Archive, unarchive, delete',
      'Rename (`/rename`)',
      'Rewind',
      'Change directory (`/cd`)',
      'One writer per session',
    ],
  ],
  [
    'Turns and input',
    [
      'Send a message',
      'Interrupt',
      'Queue while a turn runs',
      'Send now (steer)',
      'Images in a message',
      'Audio or documents in a message',
      '`@` file mentions',
      'Shell escape (`!command`)',
      'Message box keys and sent-message recall',
      'Streamed text and thinking',
      'Errors, retries, refusals',
    ],
  ],
  [
    'Models, effort and output',
    [
      'Model picker',
      'Effort or thinking level',
      'Effort set again on a new binary',
      'Fast mode, speed tier',
      'Start options (approval, model, effort)',
      'Output style',
      'Advisor model',
      'Auto-compact window',
      'Reasoning summary',
      'Personality',
    ],
  ],
  [
    'Permissions and approvals',
    [
      'Permission level picker',
      'Preferences default',
      'Approval cards',
      'Approve for the session',
      'Deny with a message',
      'Questions to the user',
      'Plan mode',
      'Sandbox settings',
      'Extra working directories',
      'Directory consent',
    ],
  ],
  [
    'Plans, goals and agent work',
    [
      'Plan or todo display',
      'Subagents shown',
      'Stop one subagent',
      'Background work',
      'Goal',
      'Code review',
      'Compact now',
      'Turn diff',
    ],
  ],
  [
    'MCP',
    [
      'MCP server status',
      'MCP enable, disable, reconnect',
      'MCP sign-in',
      'MCP input (elicitation)',
    ],
  ],
  [
    'Commands, skills, hooks and extensions',
    [
      '`/` list: commands and skills',
      'Hooks',
      'Plugins and extensions',
      'Extension status, widgets, title',
      'Install or configure plugins, skills',
    ],
  ],
  [
    'Usage, limits and account',
    [
      'Token usage and context meter',
      'Cost',
      'Plan rate limits',
      'Sign-in state',
      'Account details',
      'Sign in and out from the pane',
    ],
  ],
  [
    'Start-time instructions, config, versions and hosts',
    [
      'Extra instructions at start',
      "Write the harness's own config",
      'Working directory and environment',
      'Version floor check',
      'Session on a remote host',
      'Agent on another host',
    ],
  ],
];

/** The lines outside fenced code blocks (a `#` or `|` inside a fence is neither a heading nor a table). */
function proseLines(doc: string): string[] {
  let fenced = false;
  return doc.split('\n').map((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return '';
    }
    return fenced ? '' : line;
  });
}

/** The text of a `##` section, up to the next `##` heading; null when the heading is absent. */
function sectionOf(doc: string, heading: string): string | null {
  const lines = proseLines(doc);
  const start = lines.indexOf(`## ${heading}`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

/** The text of a `###` subsection of a section, up to the next `###` or `##` heading; null when it is absent. */
function subsectionOf(section: string, heading: string): string | null {
  const lines = section.split('\n');
  const start = lines.indexOf(`### ${heading}`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^#{2,3} /.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

/** A row's cells: split on `|` not escaped with a backslash, the outer pipes dropped, each cell trimmed. */
function cellsOf(line: string): string[] {
  const body = line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '');
  return body.split(/(?<!\\)\|/).map((c) => c.trim());
}

interface Table {
  header: string[];
  rows: string[][];
  /** The label of the table: the last non-blank, non-table line before it (a bold line in the matrix). */
  label: string;
}

/**
 * Every `|` block of a text: the ones that are tables (a header, a delimiter row with as many cells, then rows), and
 * the first line of each one that is not (a stray row after a blank line, a block with no delimiter row).
 */
function blocksOf(text: string): { tables: Table[]; malformed: string[] } {
  const tables: Table[] = [];
  const malformed: string[] = [];
  let block: string[] = [];
  let label = '';
  let lastProse = '';
  const flush = () => {
    if (block.length === 0) return;
    const header = cellsOf(block[0]!);
    const delimiter = block[1] === undefined ? null : cellsOf(block[1]);
    if (
      delimiter &&
      delimiter.length === header.length &&
      delimiter.every((c) => /^:?-{3,}:?$/.test(c))
    ) {
      tables.push({ header, rows: block.slice(2).map(cellsOf), label });
    } else malformed.push(block[0]!.trim());
    block = [];
  };
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('|')) {
      if (block.length === 0) label = lastProse;
      block.push(line);
    } else {
      flush();
      if (line.trim()) lastProse = line.trim();
    }
  }
  flush();
  return { tables, malformed };
}

const tablesOf = (text: string): Table[] => blocksOf(text).tables;

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, a repeat numbered `-1`, `-2`, ... */
function anchorsOf(doc: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of proseLines(doc)) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = m[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

/** The first column of a vocabulary table of the section (the one whose header starts with `first`). */
function vocabulary(section: string, first: string): string[] | null {
  const table = tablesOf(section).find((t) => t.header[0] === first);
  return table ? table.rows.map((r) => r[0] ?? '') : null;
}

/** Everything wrong with the matrix, each as one line; empty when the document is in shape. */
function matrixProblems(doc: string): string[] {
  const problems: string[] = [];
  const section = sectionOf(doc, SECTION);
  if (section === null) return [`no "## ${SECTION}" section`];

  const statuses = vocabulary(section, 'Status');
  if (JSON.stringify(statuses) !== JSON.stringify(STATUSES)) {
    problems.push(
      `the Status table lists ${JSON.stringify(statuses)}, the test knows ${JSON.stringify(STATUSES)}`,
    );
  }
  const marks = vocabulary(section, 'Mark');
  if (JSON.stringify(marks) !== JSON.stringify(MARKS)) {
    problems.push(
      `the Mark table lists ${JSON.stringify(marks)}, the test knows ${JSON.stringify(MARKS)}`,
    );
  }

  const matrixText = subsectionOf(section, 'Matrix');
  if (matrixText === null) problems.push('no "### Matrix" subsection');
  const { tables: matrices, malformed } = blocksOf(matrixText ?? '');
  for (const line of malformed)
    problems.push(`under Matrix, a \`|\` block that is not a table: ${line}`);
  const found = matrices.map(
    (t) => [t.label.replace(/^\*\*|\*\*$/g, ''), t.rows.map((r) => r[0] ?? '')] as const,
  );
  if (JSON.stringify(found) !== JSON.stringify(MATRIX)) {
    problems.push(`the matrix tables and their rows differ from MATRIX: ${JSON.stringify(found)}`);
  }
  const names = new Set<string>();
  for (const table of matrices) {
    if (JSON.stringify(table.header) !== JSON.stringify(HEADER)) {
      problems.push(
        `a matrix table has the columns ${JSON.stringify(table.header)}, expected ${JSON.stringify(HEADER)}`,
      );
      continue;
    }
    if (table.rows.length === 0) problems.push('a matrix table has no rows');
    for (const row of table.rows) {
      const name = row[0] ?? '';
      const at = name || `(unnamed row: ${row.join(' | ')})`;
      if (!name) problems.push(`a matrix row has no capability name: ${row.join(' | ')}`);
      else if (names.has(name)) problems.push(`the capability "${name}" is listed twice`);
      names.add(name);
      if (row.length !== HEADER.length) {
        problems.push(`"${at}" has ${row.length} cells, expected ${HEADER.length}`);
        continue;
      }
      for (let i = 1; i <= HEADER.length - 2; i++) {
        const cell = row[i]!;
        const m = /^(\S+) (\S+)$/.exec(cell);
        if (!m || !STATUSES.includes(m[1]!) || !MARKS.includes(m[2]!)) {
          problems.push(
            `"${at}", ${HEADER[i]}: "${cell}" is not "<status> <mark>" of the closed sets`,
          );
        } else if (m[1] === 'decided-against' && !/\]\([^)]+\)/.test(row[HEADER.length - 1]!)) {
          problems.push(
            `"${at}", ${HEADER[i]}: decided-against with no link to its rationale in Notes`,
          );
        }
      }
    }
  }

  const anchors = anchorsOf(doc);
  for (const m of section.matchAll(/\]\(#([^)\s]+)\)/g)) {
    if (!anchors.has(m[1]!))
      problems.push(`the link to #${m[1]} resolves to no heading of the document`);
  }

  const floorTable = tablesOf(section).find(
    (t) => t.header[0] === 'Constant' && t.header[1] === 'Floor',
  );
  if (!floorTable) problems.push('no "Version floors" table (columns Constant, Floor, ...)');
  const basisTables = tablesOf(sectionOf(doc, 'Version basis') ?? '');
  for (const [name, value] of Object.entries(FLOORS)) {
    if (floorTable && !floorTable.rows.some((r) => r[0] === `\`${name}\``)) {
      problems.push(`the Version floors table does not name ${name}`);
    }
    if (!basisTables.some((t) => t.rows.some((r) => (r[0] ?? '').includes(`\`${name}\``)))) {
      problems.push(`the Version basis table does not name \`${name}\``);
    }
    for (const table of tablesOf(proseLines(doc).join('\n'))) {
      for (const row of table.rows) {
        if (!(row[0] ?? '').includes(`\`${name}\``)) continue;
        if (row[1] !== value)
          problems.push(`a row naming ${name} states "${row[1]}", the code has ${value}`);
      }
    }
  }
  return problems;
}

/** The document with one exact piece of text replaced; the piece must occur exactly once. */
function broken(find: string | RegExp, replace: string): string {
  const hits =
    typeof find === 'string'
      ? DOC.split(find).length - 1
      : (DOC.match(new RegExp(find, 'g')) ?? []).length;
  if (hits !== 1) throw new Error(`the mutation's text occurs ${hits} times: ${String(find)}`);
  return DOC.replace(find, replace);
}

describe('agent-harness-inventory.md "At a glance"', () => {
  it('is in shape: closed vocabulary, full rows, linked decisions, resolving anchors, floors equal to the code', () => {
    expect(matrixProblems(DOC)).toEqual([]);
  });

  it('pins the matrix: 9 tables, 73 capability families, each with a cell for all five harnesses', () => {
    expect(MATRIX).toHaveLength(9);
    expect(MATRIX.flatMap(([, rows]) => rows)).toHaveLength(73);
  });

  describe('each rule fails on a broken copy', () => {
    const fails = (doc: string, pattern: RegExp) => {
      const problems = matrixProblems(doc);
      expect(
        problems.some((p) => pattern.test(p)),
        problems.join('\n'),
      ).toBe(true);
    };

    it('a status outside the closed set', () => {
      fails(
        broken('| Start a new session | plumbing L |', '| Start a new session | built L |'),
        /is not "<status> <mark>"/,
      );
    });
    it('a mark outside the closed set', () => {
      fails(
        broken('| Start a new session | plumbing L |', '| Start a new session | plumbing X |'),
        /is not "<status> <mark>"/,
      );
    });
    it('a cell with no mark', () => {
      fails(
        broken('| Start a new session | plumbing L |', '| Start a new session | plumbing |'),
        /is not "<status> <mark>"/,
      );
    });
    it('a vocabulary table that differs from the test', () => {
      fails(
        broken('| typed | offered in the `/` list', '| slash | offered in the `/` list'),
        /the Status table lists/,
      );
      fails(broken('| L | live:', '| R | live:'), /the Mark table lists/);
    });
    it('a missing harness column', () => {
      const doc = DOC.replace(
        '| Capability | Claude | Codex | Pi | agy | Grok | Notes |\n| --- | --- | --- | --- | --- | --- | --- |\n| Start a new session',
        '| Capability | Claude | Codex | Pi | agy | Notes |\n| --- | --- | --- | --- | --- | --- |\n| Start a new session',
      );
      expect(doc).not.toBe(DOC);
      fails(doc, /has the columns/);
    });
    it('a row missing a cell', () => {
      fails(
        broken(
          '| Interrupt | control T | control T | control F | control F | control F | |',
          '| Interrupt | control T | control T | control F | control F | |',
        ),
        /has 6 cells, expected 7/,
      );
    });
    it('a row with no capability name', () => {
      fails(broken('| Interrupt | control T |', '|  | control T |'), /has no capability name/);
    });
    it('a decided-against cell with no link to its rationale', () => {
      fails(
        broken('| deprecated in 0.178: [gaps](#gaps-worth-building) |', '| deprecated in 0.178 |'),
        /decided-against with no link/,
      );
    });
    it('an anchor link that resolves to no heading', () => {
      fails(
        broken('| Pi: [rank 26](#gaps-worth-building) |', '| Pi: [rank 26](#gaps-worth-buildin) |'),
        /#gaps-worth-buildin resolves to no heading/,
      );
    });
    it('a floor that differs from its constant, in the floors table and in Version basis', () => {
      fails(
        broken('| `PI_MIN_VERSION` | 1.10.0 |', '| `PI_MIN_VERSION` | 1.9.0 |'),
        /naming PI_MIN_VERSION states "1.9.0"/,
      );
      fails(
        broken(
          /\| Cockpit Codex floor `CODEX_MIN_VERSION` \| [^|]+ \|/,
          '| Cockpit Codex floor `CODEX_MIN_VERSION` | 0.1.0 |',
        ),
        /naming CODEX_MIN_VERSION states "0.1.0"/,
      );
    });
    it('a renamed header cell', () => {
      fails(
        broken('**MCP**\n\n| Capability | Claude |', '**MCP**\n\n| Feature | Claude |'),
        /has the columns \["Feature"/,
      );
    });
    it('a matrix table with a column dropped and a bad cell', () => {
      const doc = broken(
        '**MCP**\n\n| Capability | Claude | Codex | Pi | agy | Grok | Notes |\n| --- | --- | --- | --- | --- | --- | --- |',
        '**MCP**\n\n| Feature | Claude | Codex | Pi | agy | Notes |\n| --- | --- | --- | --- | --- | --- |',
      ).replace('| MCP sign-in | n/a - |', '| MCP sign-in | bogus - |');
      fails(doc, /has the columns/);
    });
    it('a blank line splitting a table', () => {
      fails(
        broken(
          '| Queue while a turn runs | control T |',
          '\n| Queue while a turn runs | control T |',
        ),
        /a `\|` block that is not a table: \| Queue while a turn runs/,
      );
    });
    it('a stray row after a table, past a blank line', () => {
      fails(
        broken(
          '| Errors, retries, refusals | pane T | pane T | pane T | pane T | pane T | notices in the transcript |\n',
          '| Errors, retries, refusals | pane T | pane T | pane T | pane T | pane T | notices in the transcript |\n\n| Stray | control T | control T | control T | control T | control T | |\n',
        ),
        /a `\|` block that is not a table: \| Stray/,
      );
    });
    it('a junk short row inside a table', () => {
      fails(
        broken(
          '| Interrupt | control T | control T | control F | control F | control F | |\n',
          '| Interrupt | control T | control T | control F | control F | control F | |\n| Junk | |\n',
        ),
        /"Junk" has 2 cells/,
      );
    });
    it('a duplicate capability name', () => {
      fails(
        broken(
          '| Interrupt | control T | control T | control F | control F | control F | |\n',
          '| Interrupt | control T | control T | control F | control F | control F | |\n| Interrupt | control T | control T | control F | control F | control F | |\n',
        ),
        /"Interrupt" is listed twice/,
      );
    });
    it('a deleted matrix table', () => {
      fails(broken(/\*\*MCP\*\*\n\n(\|[^\n]*\n)+\n/, ''), /differ from MATRIX/);
    });
    it('a row added, renamed or dropped against MATRIX', () => {
      fails(broken('| Turn diff | n/a - |', '| Turn diffs | n/a - |'), /differ from MATRIX/);
    });
    it('a Version basis row deleted, or its constant without backticks', () => {
      fails(
        broken(/\n\| Cockpit Pi floor `PI_MIN_VERSION` \|[^\n]*/, ''),
        /Version basis table does not name `PI_MIN_VERSION`/,
      );
      fails(
        broken('Cockpit Codex floor `CODEX_MIN_VERSION`', 'Cockpit Codex floor CODEX_MIN_VERSION'),
        /Version basis table does not name `CODEX_MIN_VERSION`/,
      );
    });
    it('a floors table that leaves a harness out', () => {
      fails(broken(/\n\| `AGY_MIN_VERSION` \| [^\n]+/, ''), /does not name AGY_MIN_VERSION/);
      fails(broken(/\n\| `GROK_MIN_VERSION` \| [^\n]+/, ''), /does not name GROK_MIN_VERSION/);
      fails(
        broken(/\n\| Cockpit Grok floor `GROK_MIN_VERSION` [^\n]*/, ''),
        /Version basis table does not name `GROK_MIN_VERSION`/,
      );
    });
  });
});
