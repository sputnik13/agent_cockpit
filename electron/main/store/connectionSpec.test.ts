import { describe, expect, it } from 'vitest';
import { sameConnectionSpec } from './connectionSpec';

describe('sameConnectionSpec', () => {
  it('ignores key order and an undefined field, nested too', () => {
    expect(sameConnectionSpec({ kind: 'remote', host: 'h', port: 22 }, { port: 22, identityPath: undefined, host: 'h', kind: 'remote' })).toBe(true);
    expect(sameConnectionSpec({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } })).toBe(true);
  });
  it('tells a different value or an extra field apart', () => {
    expect(sameConnectionSpec({ kind: 'remote', host: 'h' }, { kind: 'remote', host: 'g' })).toBe(false);
    expect(sameConnectionSpec({ kind: 'remote', host: 'h' }, { kind: 'remote', host: 'h', identityPath: '/k' })).toBe(false);
  });
  it('reads an absent spec as null', () => {
    expect(sameConnectionSpec(undefined, null)).toBe(true);
    expect(sameConnectionSpec(undefined, { kind: 'local' })).toBe(false);
  });
});
