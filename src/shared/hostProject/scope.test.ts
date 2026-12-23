import { describe, expect, it } from 'vitest';
import {
  asTerminalScopeId,
  describeScopeId,
  homeScopeId,
  isHomeScopeId,
  parseTerminalScopeId,
  scopeProjectId,
  ScopeIdError,
  SCOPE_SEPARATOR,
  terminalScopeId,
} from './scope';

describe('terminal scope ids (P4.5)', () => {
  it('a home scope id IS the project id, so every existing project-keyed cache and channel is unchanged', () => {
    expect(homeScopeId('p1')).toBe('p1');
    expect(terminalScopeId('p1', 'h-home', 'h-home')).toBe('p1');
    expect(isHomeScopeId('p1')).toBe(true);
    expect(parseTerminalScopeId('p1')).toEqual({ projectId: 'p1', hostId: null });
  });

  it('a scope on another host is project NUL host and is never a project id', () => {
    const id = terminalScopeId('p1', 'h-other', 'h-home');
    expect(id).toBe(`p1${SCOPE_SEPARATOR}h-other`);
    expect(isHomeScopeId(id)).toBe(false);
    expect(parseTerminalScopeId(id)).toEqual({ projectId: 'p1', hostId: 'h-other' });
    expect(scopeProjectId(id)).toBe('p1');
  });

  it('refuses ids that cannot round-trip (empty parts, a NUL in a part, more than one separator)', () => {
    expect(() => terminalScopeId('', 'h', 'x')).toThrow(ScopeIdError);
    expect(() => terminalScopeId('p\0q', 'h', 'x')).toThrow(ScopeIdError);
    expect(() => terminalScopeId('p', 'h\0i', 'x')).toThrow(ScopeIdError);
    expect(parseTerminalScopeId('')).toBeNull();
    expect(parseTerminalScopeId('p\0')).toBeNull();
    expect(parseTerminalScopeId('\0h')).toBeNull();
    expect(parseTerminalScopeId('p\0h\0i')).toBeNull();
    expect(asTerminalScopeId(42)).toBeNull();
    expect(asTerminalScopeId('p\0h')).toBe('p\0h');
  });

  it('describes a scope for a message without a raw NUL', () => {
    expect(describeScopeId('p1')).toBe('p1');
    expect(describeScopeId(terminalScopeId('p1', 'h-other', 'h-home'))).toBe('p1 on host h-other');
    expect(describeScopeId('a\0b\0c')).toBe('a\\0b\\0c');
    expect(describeScopeId('a\0b\0c')).not.toContain('\0');
  });
});
