#!/usr/bin/env node
// Contract test for scripts/lib/process-table.mjs (run: node --test scripts/test-process-table.mjs).
// It only parses fixed text and reads this test's own process; it signals nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  isAppOrMuxExecutable,
  normalizeStarted,
  parseProcessTable,
  processTable,
} from './lib/process-table.mjs';

const C_ROW = '  123     1   123 Ss   Tue Dec  2 00:35:54 2026 /usr/bin/node scripts/run-dev.mjs';

test('parses a C-locale row, collapsing the padding inside lstart', () => {
  const [row] = parseProcessTable(`${C_ROW}\n`);
  assert.deepEqual(row, {
    pid: 123,
    ppid: 1,
    pgid: 123,
    state: 'Ss',
    started: 'Tue Dec 2 00:35:54 2026',
    command: '/usr/bin/node scripts/run-dev.mjs',
  });
});

test('a padded and an unpadded start value compare equal after normalizing', () => {
  assert.equal(normalizeStarted('Tue Dec  2 00:35:54 2026    '), 'Tue Dec 2 00:35:54 2026');
  assert.notEqual('Tue Dec  2 00:35:54 2026    ', 'Tue Dec 2 00:35:54 2026');
});

test('locale-formatted rows (fr_FR, de_DE, ja_JP) do not parse: ps must run in C', () => {
  for (const lstart of ['mar. 22 déc. 00:35:54 2026', 'Di 22 Dez 00:35:54 2026', '2026年12月22日 00:35:54']) {
    assert.deepEqual(parseProcessTable(`  9 1 9 Ss ${lstart} cmd`), [], lstart);
  }
});

test('processTable reads this process under any inherited locale, and its start equals the C form', () => {
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
  try {
    for (const locale of ['fr_FR.UTF-8', 'de_DE.UTF-8', 'ja_JP.UTF-8', 'C']) {
      process.env.LC_ALL = locale;
      process.env.LANG = locale;
      const own = processTable().find((entry) => entry.pid === process.pid);
      assert.ok(own, `own row found under ${locale}`);
      const direct = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      });
      assert.equal(own.started, normalizeStarted(direct));
    }
  } finally {
    // Restored even when an assertion fails, so a failure cannot leave a locale for later tests.
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test('isAppOrMuxExecutable matches the mux binary and the app, not look-alikes', () => {
  assert.ok(isAppOrMuxExecutable({ command: '/x/cockpit-mux-darwin-arm64 serve' }));
  assert.ok(isAppOrMuxExecutable({ command: '/r/Agent Cockpit.app/Contents/MacOS/Agent Cockpit --x' }));
  assert.ok(!isAppOrMuxExecutable({ command: 'vim cockpit-muxer.txt' }));
});
