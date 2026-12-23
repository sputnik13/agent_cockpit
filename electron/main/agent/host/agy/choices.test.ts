// @vitest-environment node
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHOICES_MAX, fileAgyChoices, memoryAgyChoices, parseChoice } from './choices';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'agy-choices-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("agy's recorded model and thinking picks (wave A1, rank 29)", () => {
  it('only {model?, thinking?, at} with text values is a choice', () => {
    expect(parseChoice({ model: 'm', at: 1 })).toEqual({ model: 'm' });
    expect(parseChoice({ model: 'm', thinking: 'high', at: 1 })).toEqual({ model: 'm', thinking: 'high' });
    for (const bad of [null, 'm', [], {}, { at: 1 }, { model: '' }, { model: 5 }, { model: 'm', mode: 'auto' }, { model: 'm\n' }, { model: 'x'.repeat(257) }]) {
      expect(parseChoice(bad)).toBeUndefined();
    }
  });

  it('a file in the profile: written whole (0600), read back by a new store, entries it cannot read kept as they were', () => {
    const path = join(tmp(), 'agy-session-choices.json');
    writeFileSync(path, JSON.stringify({ future: { model: 'm', extra: true } }));
    const a = fileAgyChoices(() => path);
    a.set('s1', { model: 'gemini-carbon', thinking: 'high' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const b = fileAgyChoices(() => path);
    expect(b.get('s1')).toEqual({ model: 'gemini-carbon', thinking: 'high' });
    expect(b.get('future')).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))['future']).toEqual({ model: 'm', extra: true });
  });

  it('a file it cannot read is never overwritten; the choice is kept in memory for this run', () => {
    const path = join(tmp(), 'agy-session-choices.json');
    writeFileSync(path, '{not json');
    const a = fileAgyChoices(() => path);
    a.set('s1', { model: 'm' });
    expect(a.get('s1')).toEqual({ model: 'm' });
    expect(readFileSync(path, 'utf8')).toBe('{not json');
  });

  it('a file that is a list, or JSON but not an object, is unreadable: never overwritten', () => {
    for (const body of ['[{"model":"m"}]', '"x"', '5', 'null']) {
      const path = join(tmp(), 'agy-session-choices.json');
      writeFileSync(path, body);
      const a = fileAgyChoices(() => path);
      a.set('s1', { model: 'm' });
      expect(a.get('s1')).toEqual({ model: 'm' });
      expect(readFileSync(path, 'utf8')).toBe(body);
    }
  });

  it('a temp file an earlier run left is replaced by a fresh 0600 one', () => {
    const path = join(tmp(), 'agy-session-choices.json');
    writeFileSync(`${path}.tmp`, 'left over');
    chmodSync(`${path}.tmp`, 0o644);
    fileAgyChoices(() => path).set('s1', { model: 'm' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(fileAgyChoices(() => path).get('s1')).toEqual({ model: 'm' });
  });

  it(`the file keeps at most ${CHOICES_MAX} entries, the oldest dropped first`, () => {
    const path = join(tmp(), 'agy-session-choices.json');
    let now = 0;
    const a = fileAgyChoices(() => path, () => (now += 1));
    for (let i = 0; i <= CHOICES_MAX; i++) a.set(`s${i}`, { model: 'm' });
    const kept = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(kept)).toHaveLength(CHOICES_MAX);
    const b = fileAgyChoices(() => path);
    expect(b.get('s0')).toBeUndefined();
    expect(b.get('s1')).toEqual({ model: 'm' });
    expect(b.get(`s${CHOICES_MAX}`)).toEqual({ model: 'm' });
  });

  it(`keeps at most ${CHOICES_MAX} entries, the oldest dropped first`, () => {
    let now = 0;
    const m = memoryAgyChoices(() => (now += 1));
    for (let i = 0; i <= CHOICES_MAX; i++) m.set(`s${i}`, { model: 'm' });
    expect(m.get('s0')).toBeUndefined();
    expect(m.get('s1')).toEqual({ model: 'm' });
    expect(m.get(`s${CHOICES_MAX}`)).toEqual({ model: 'm' });
  });
});
