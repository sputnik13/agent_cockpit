// @vitest-environment node
/**
 * The worked examples of docs/reference/harness-yaml.md, read from the page itself and parsed by the real parser, so
 * the reference cannot drift from the code: each example parses with no notices to the config written here, and gives
 * the bar the page describes; the "file with mistakes" gives exactly the notices the page lists.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseHarnessStatus, type HarnessStatusConfig } from './harnessStatus';
import { configuredLimits, statusSectionFor, usageShownFor, type UsageShown } from './limitItems';
import { NATIVE_HARNESS_IDS, type NativeHarnessId } from './types';

const page = readFileSync(join(__dirname, '../../../docs/reference/harness-yaml.md'), 'utf8');

/** The fenced blocks of a `###` section of the page, by language. */
function blocks(heading: string, lang: string): string[] {
  const start = page.indexOf(`\n### ${heading}\n`);
  if (start < 0) throw new Error(`no section "${heading}"`);
  const next = page.indexOf('\n#', start + heading.length + 6);
  const body = page.slice(start, next < 0 ? undefined : next);
  return [...body.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m) => m[1]!);
}

const s = (lines: string[][], colors = true) => ({ colors, separator: ' | ', lines });
/** agy draws the context and never a cost, with or without a section naming `context-used` (it reports none). */
const AGY_DEFAULT: UsageShown = { context: true, cost: false };
/** grok draws neither part and reads no section: its adapter reports no usage (the meter is a later decision, GP9). */
const GROK_NONE: UsageShown = { context: false, cost: false };
const all = { fiveHour: { used: 10 }, sevenDay: { used: 20 } };

interface Case {
  heading: string;
  config: HarnessStatusConfig;
  usage: Record<NativeHarnessId, UsageShown>;
  limits: Record<NativeHarnessId, string[]>;
}

const CASES: Case[] = [
  {
    heading: 'Example 1: minimal',
    config: {},
    usage: { claude: { context: true, cost: true }, codex: { context: true, cost: true }, pi: { context: true, cost: false }, agy: AGY_DEFAULT, grok: GROK_NONE },
    limits: { claude: [], codex: [], pi: [], agy: [], grok: [] },
  },
  {
    heading: 'Example 2: Claude only',
    config: { claude: s([['five-hour-limit', 'weekly-limit'], ['context-used', 'cost']]) },
    usage: { claude: { context: true, cost: true }, codex: { context: true, cost: true }, pi: { context: true, cost: false }, agy: AGY_DEFAULT, grok: GROK_NONE },
    limits: { claude: ['five-hour-limit', 'weekly-limit'], codex: [], pi: [], agy: [], grok: [] },
  },
  {
    heading: 'Example 3: all three harnesses',
    config: {
      claude: s([['project-name', 'git-branch', 'model'], ['five-hour-limit', 'weekly-limit', 'context-used', 'cost']]),
      codex: s([['model-with-reasoning', 'permission-mode'], ['weekly-limit', 'five-hour-limit', 'context-used']], false),
      pi: s([['context-used', 'cost']]),
    },
    usage: { claude: { context: true, cost: true }, codex: { context: true, cost: false }, pi: { context: true, cost: true }, agy: AGY_DEFAULT, grok: GROK_NONE },
    limits: { claude: ['five-hour-limit', 'weekly-limit'], codex: ['weekly-limit', 'five-hour-limit'], pi: [], agy: [], grok: [] },
  },
  {
    heading: 'Example 4: hiding the cost',
    config: { claude: s([['context-used']]), codex: s([['context-used']]), pi: s([['context-used']]) },
    usage: { claude: { context: true, cost: false }, codex: { context: true, cost: false }, pi: { context: true, cost: false }, agy: AGY_DEFAULT, grok: GROK_NONE },
    limits: { claude: [], codex: [], pi: [], agy: [], grok: [] },
  },
  {
    heading: "Example 5: Antigravity's plan limits",
    config: { agy: s([['five-hour-limit', 'weekly-limit', 'context-used']]) },
    usage: { claude: { context: true, cost: true }, codex: { context: true, cost: true }, pi: { context: true, cost: false }, agy: AGY_DEFAULT, grok: GROK_NONE },
    limits: { claude: [], codex: [], pi: [], agy: ['five-hour-limit', 'weekly-limit'], grok: [] },
  },
];

describe('docs/reference/harness-yaml.md examples, through the real parser', () => {
  it.each(CASES)('$heading parses with no notices and gives the bar the page describes', ({ heading, config, usage, limits }) => {
    const [yaml, ...more] = blocks(heading, 'yaml');
    expect(more).toEqual([]);
    const parsed = parseHarnessStatus(yaml!);
    expect(parsed.notices).toEqual([]);
    expect(parsed.config).toEqual(config);
    for (const harness of NATIVE_HARNESS_IDS) {
      const section = statusSectionFor(parsed.config, harness);
      expect(usageShownFor(harness, section)).toEqual(usage[harness]);
      // Pi reports no plan limits; Claude, Codex and agy are given both windows here.
      const reported = harness === 'pi' ? null : { type: 'limits' as const, ...all };
      expect(configuredLimits(section, reported).map((p) => p.item)).toEqual(limits[harness]);
    }
  });

  it('the file with mistakes is still usable and logs exactly the lines the page lists', () => {
    const [yaml] = blocks('A file with mistakes', 'yaml');
    const [listed] = blocks('A file with mistakes', 'text');
    const parsed = parseHarnessStatus(yaml!);
    expect(parsed.notices).toEqual(listed!.trim().split('\n'));
    expect(parsed.config).toEqual({ claude: s([['five-hour-limit']]) });
    expect(usageShownFor('claude', parsed.config?.claude)).toEqual({ context: false, cost: false });
    expect(usageShownFor('pi', statusSectionFor(parsed.config, 'pi'))).toEqual({ context: true, cost: false });
  });

  it('every item name the page lists is one the parser knows, and the page lists every one', async () => {
    const { STATUS_ITEMS } = await import('./harnessStatus');
    const items = page.slice(page.indexOf('\n## Items\n'), page.indexOf('\n## What each harness shows\n'));
    const named = [...items.matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map((m) => m[1]!);
    expect(named.filter((n) => n !== 'approval-mode').sort()).toEqual([...STATUS_ITEMS].sort());
    expect(parseHarnessStatus('version: 1\nclaude:\n  lines: [[approval-mode]]\n').config?.claude?.lines).toEqual([['permission-mode']]);
  });

  it('the notice table matches the messages the parser writes', () => {
    const table = page.slice(page.indexOf('\n## Notices\n'), page.indexOf('\n## What the file cannot do\n'));
    const fixed = [...table.matchAll(/^\| `(harness\.yaml[^`]*)` \|/gm)].map((m) => m[1]!);
    expect(fixed).toEqual(['harness.yaml is over 64 KiB, ignored', 'harness.yaml is not valid YAML, ignored', 'harness.yaml: only version 1 is understood, ignored']);
    expect(parseHarnessStatus('a'.repeat(64 * 1024 + 1)).notices).toEqual([fixed[0]]);
    expect(parseHarnessStatus('version: 1\na: &x [model]\nclaude:\n  lines: [*x]\n').notices).toEqual([fixed[1]]);
    expect(parseHarnessStatus('version: "1"\n').notices).toEqual([fixed[2]]);
    expect(parseHarnessStatus('version: 1\npi: {}\n').notices).toEqual(['pi.lines: expected a list of lines, none shown']);
    expect(parseHarnessStatus('version: 1\ncodex:\n  lines: [[7]]\n').notices).toEqual(['codex: unknown item 7 ignored']);
  });
});
