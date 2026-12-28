import { describe, expect, it } from 'vitest';
import { ipcErrorText } from './ipcError';

describe('ipcErrorText', () => {
  it("strips Electron's invoke wrapper and the Error prefix(es)", () => {
    expect(ipcErrorText(new Error("Error invoking remote method 'x:y': Error: Error: no such file"))).toBe('no such file');
  });
  it('trims and keeps plain messages', () => {
    expect(ipcErrorText(new Error('  plain  '))).toBe('plain');
  });
  it('stringifies a non-Error', () => {
    expect(ipcErrorText('oops')).toBe('oops');
    expect(ipcErrorText(42)).toBe('42');
  });
});
