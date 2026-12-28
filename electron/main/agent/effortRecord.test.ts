/**
 * The app's record of each Claude or Codex agent id's effort (`effortRecord.ts`): what it reads, and that it never
 * loses or rewrites what it cannot read.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileEffortRecord, memoryEffortRecord, parseEffortEntry } from './effortRecord';

const dirs: string[] = [];
const fileIn = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'effort-record-'));
  dirs.push(d);
  return join(d, 'agent-efforts.json');
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the effort record', () => {
  it('reads only an entry of exactly {effort} with a level-shaped value', () => {
    expect(parseEffortEntry({ effort: 'medium' })).toBe('medium');
    expect(parseEffortEntry({ effort: 'xhigh' })).toBe('xhigh');
    expect(parseEffortEntry({ effort: 'medium', model: 'x' })).toBeUndefined();
    expect(parseEffortEntry({ effort: '' })).toBeUndefined();
    expect(parseEffortEntry({ effort: 'Medium' })).toBeUndefined();
    expect(parseEffortEntry({ effort: 'a b' })).toBeUndefined();
    expect(parseEffortEntry({ effort: 3 })).toBeUndefined();
    expect(parseEffortEntry('medium')).toBeUndefined();
    expect(parseEffortEntry(['medium'])).toBeUndefined();
    expect(parseEffortEntry(null)).toBeUndefined();
  });

  it('in memory: set, get, delete; a value that is no level is not kept', () => {
    const r = memoryEffortRecord();
    r.set('a', 'low');
    r.set('b', 'not a level');
    expect(r.get('a')).toBe('low');
    expect(r.get('b')).toBeUndefined();
    r.delete('a');
    expect(r.get('a')).toBeUndefined();
  });

  it('in the profile: a new run reads what an earlier one wrote (0600), and a delete removes it', () => {
    const file = fileIn();
    fileEffortRecord(() => file).set('a', 'medium');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: { effort: 'medium' } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const next = fileEffortRecord(() => file);
    expect(next.get('a')).toBe('medium');
    next.delete('a');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
  });

  it('keeps an entry it cannot read as it was, reading it as no effort', () => {
    const file = fileIn();
    writeFileSync(file, JSON.stringify({ old: { effort: 'high', extra: 1 } }));
    const r = fileEffortRecord(() => file);
    expect(r.get('old')).toBeUndefined();
    r.set('a', 'low');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ old: { effort: 'high', extra: 1 }, a: { effort: 'low' } });
  });

  it('never overwrites a file it cannot read; the value is kept in memory for this run', () => {
    const file = fileIn();
    writeFileSync(file, '{not json');
    const r = fileEffortRecord(() => file);
    r.set('a', 'low');
    expect(r.get('a')).toBe('low');
    expect(readFileSync(file, 'utf8')).toBe('{not json');
  });
});
