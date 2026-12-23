import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DARK_SCHEME_ID,
  DEFAULT_LIGHT_SCHEME_ID,
  DEFAULT_SCHEME_ID,
  INITIAL_SCHEME_SWITCH,
  SCHEMES,
  SCHEME_IDS,
  initialSchemeFromArgv,
  isSchemeId,
  resolveSchemeId,
  type SchemeChoice,
} from './schemes';

const reviewed = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../design/mockups/ux-revamp/schemes.json'),
    'utf8',
  ),
) as Record<string, { label: string; kind: string; ui: object; syntax: object; terminal: object }>;

describe('scheme records', () => {
  it('are the reviewed records in design/mockups/ux-revamp/schemes.json', () => {
    expect(new Set(SCHEME_IDS)).toEqual(new Set(Object.keys(reviewed)));
    for (const id of SCHEME_IDS) {
      const record = SCHEMES[id];
      const source = reviewed[id]!;
      expect(record.label, id).toBe(source.label);
      expect(record.kind, id).toBe(source.kind);
      expect(record.ui, id).toEqual(source.ui);
      expect(record.syntax, id).toEqual(source.syntax);
      // The only terminal value the code adds is High Contrast's minimum contrast ratio.
      const { minimumContrastRatio, ...terminal } = record.terminal;
      expect(terminal, id).toEqual(source.terminal);
      expect(minimumContrastRatio, id).toBe(id === 'high-contrast' ? 7 : undefined);
    }
  });

  it('lists the picker order: the default first, Classic last', () => {
    expect(SCHEME_IDS).toEqual([
      'solarized-dark',
      'graphite',
      'nord',
      'gruvbox-dark',
      'solarized-light',
      'github-light',
      'high-contrast',
      'solarized-dark-classic',
    ]);
    expect(DEFAULT_SCHEME_ID).toBe('solarized-dark');
    expect(SCHEMES[DEFAULT_LIGHT_SCHEME_ID].kind).toBe('light');
    expect(SCHEMES[DEFAULT_DARK_SCHEME_ID].kind).toBe('dark');
  });

  it('knows its own ids and nothing else', () => {
    expect(isSchemeId('nord')).toBe(true);
    expect(isSchemeId('toString')).toBe(false);
    expect(isSchemeId('Nord')).toBe(false);
    expect(isSchemeId(undefined)).toBe(false);
  });
});

describe('resolveSchemeId', () => {
  const choice: SchemeChoice = {
    colorScheme: 'nord',
    matchSystemScheme: false,
    lightScheme: 'github-light',
    darkScheme: 'gruvbox-dark',
  };

  it('is the chosen scheme while "Match the system" is off, whatever the system shows', () => {
    expect(resolveSchemeId(choice, true)).toBe('nord');
    expect(resolveSchemeId(choice, false)).toBe('nord');
  });

  it('follows the system with "Match the system" on', () => {
    const matching = { ...choice, matchSystemScheme: true };
    expect(resolveSchemeId(matching, true)).toBe('gruvbox-dark');
    expect(resolveSchemeId(matching, false)).toBe('github-light');
  });
});

describe('initialSchemeFromArgv', () => {
  it('reads the scheme the main process put on the command line', () => {
    expect(initialSchemeFromArgv(['electron', `${INITIAL_SCHEME_SWITCH}github-light`])).toBe(
      'github-light',
    );
  });

  it('ignores a missing or unknown scheme', () => {
    expect(initialSchemeFromArgv(['electron', '--other=1'])).toBeUndefined();
    expect(initialSchemeFromArgv([`${INITIAL_SCHEME_SWITCH}nope`])).toBeUndefined();
  });
});
