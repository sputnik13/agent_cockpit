/**
 * The harness status config (`~/.config/agent-cockpit/harness.yaml` on the host a session runs on): per harness
 * (`claude`, `codex`, `pi`, `agy`), which status items the user wants. Reference for people and agents writing the file:
 * docs/reference/harness-yaml.md. The pane draws each item once: the plan limits, the context meter and the
 * cost in the composer's control bar (`limitItems.ts`; with no section for the harness the meter shows, and the cost
 * too except for Pi, whose cost shows only when its section asks); every other item is already shown by the pane (header, bar controls) and is not drawn again, but
 * stays valid here so one file serves every item. This file owns the vocabulary and the validation,
 * so the app, its tests and any tool that writes the file agree on one definition. Parsing is strict at the
 * boundary: a file that is oversized, not YAML, or not version 1 yields no config; inside a section, an unknown
 * item name is dropped and reported, and a value of the wrong type falls back to its default.
 */
import { parse } from 'yaml';

export const STATUS_ITEMS = [
  'project-name',
  'git-branch',
  'model',
  'model-with-reasoning',
  'permission-mode',
  'context-used',
  'five-hour-limit',
  'weekly-limit',
  'task-progress',
  'cost',
] as const;
export type StatusItem = (typeof STATUS_ITEMS)[number];

/** Names a config may use for an item, mapped to the one the app renders (Codex's own name for the mode). */
const ALIASES: Readonly<Record<string, StatusItem>> = {
  'approval-mode': 'permission-mode',
};

export interface StatusSection {
  colors: boolean;
  separator: string;
  lines: StatusItem[][];
}

/**
 * One optional section per harness. Additive: an app older than a section ignores its key (it reads only the sections
 * it knows), so a file written for a newer app stays harmless to an older one.
 */
export interface HarnessStatusConfig {
  claude?: StatusSection;
  codex?: StatusSection;
  pi?: StatusSection;
  /** agy (wave A3): its plan limits come from `agy usage --json`, read by the helper. */
  agy?: StatusSection;
}

export interface ParsedHarnessStatus {
  config: HarnessStatusConfig | null;
  /** What was dropped or refused, one line each (unknown items, a rejected file). */
  notices: string[];
}

export const HARNESS_STATUS_MAX_BYTES = 64 * 1024;
const MAX_LINES = 6;
const MAX_ITEMS_PER_LINE = 12;
const MAX_SEPARATOR = 8;
const DEFAULT_SEPARATOR = ' | ';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function section(raw: unknown, name: string, notices: string[]): StatusSection | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) {
    notices.push(`${name}: expected a mapping, ignored`);
    return undefined;
  }
  const colors = typeof raw['colors'] === 'boolean' ? raw['colors'] : true;
  const sep = raw['separator'];
  const separator = typeof sep === 'string' && sep.length > 0 && sep.length <= MAX_SEPARATOR ? sep : DEFAULT_SEPARATOR;
  const lines: StatusItem[][] = [];
  if (!Array.isArray(raw['lines'])) {
    notices.push(`${name}.lines: expected a list of lines, none shown`);
  } else {
    for (const [n, line] of raw['lines'].slice(0, MAX_LINES).entries()) {
      if (!Array.isArray(line)) {
        notices.push(`${name}.lines[${n}]: expected a list of item names, ignored`);
        continue;
      }
      const items: StatusItem[] = [];
      for (const entry of line.slice(0, MAX_ITEMS_PER_LINE)) {
        const key = typeof entry === 'string' ? entry : '';
        const item = ALIASES[key] ?? ((STATUS_ITEMS as readonly string[]).includes(key) ? (key as StatusItem) : null);
        if (item) items.push(item);
        else notices.push(`${name}: unknown item ${JSON.stringify(typeof entry === 'string' ? entry.slice(0, 40) : entry)} ignored`);
      }
      if (items.length) lines.push(items);
    }
  }
  return { colors, separator, lines };
}

/** Parse and validate the file's text; never throws. */
export function parseHarnessStatus(text: string): ParsedHarnessStatus {
  const notices: string[] = [];
  if (new TextEncoder().encode(text).length > HARNESS_STATUS_MAX_BYTES) return { config: null, notices: ['harness.yaml is over 64 KiB, ignored'] };
  let doc: unknown;
  try {
    // The core schema (no custom tags) and no aliases: the file is data, nothing is expanded or constructed.
    doc = parse(text, { schema: 'core', maxAliasCount: 0, strict: true, logLevel: 'silent' });
  } catch {
    return { config: null, notices: ['harness.yaml is not valid YAML, ignored'] };
  }
  if (!isObj(doc) || doc['version'] !== 1) return { config: null, notices: ['harness.yaml: only version 1 is understood, ignored'] };
  const claude = section(doc['claude'], 'claude', notices);
  const codex = section(doc['codex'], 'codex', notices);
  const pi = section(doc['pi'], 'pi', notices);
  const agy = section(doc['agy'], 'agy', notices);
  return {
    config: { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), ...(pi ? { pi } : {}), ...(agy ? { agy } : {}) },
    notices,
  };
}
