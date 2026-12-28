import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFocus, writeFocus } from './focusMemory';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/fakeLocalStorage';

let store: Map<string, string>;

beforeEach(() => {
  store = installFakeLocalStorage();
});

afterEach(() => {
  removeFakeLocalStorage();
});

describe('focusMemory', () => {
  it('round-trips a value per (namespace, project)', () => {
    writeFocus('pane', 'projA', '%3');
    expect(readFocus('pane', 'projA')).toBe('%3');
  });

  it('isolates by namespace and by project', () => {
    writeFocus('pane', 'projA', '%3');
    writeFocus('panel', 'projA', 'changes');
    writeFocus('pane', 'projB', '%9');
    expect(readFocus('pane', 'projA')).toBe('%3');
    expect(readFocus('panel', 'projA')).toBe('changes');
    expect(readFocus('pane', 'projB')).toBe('%9');
    expect(readFocus('pane', 'projC')).toBeNull();
  });

  it('writing null clears the value', () => {
    writeFocus('pane', 'projA', '%3');
    writeFocus('pane', 'projA', null);
    expect(readFocus('pane', 'projA')).toBeNull();
  });

  it('treats a null projectId as a no-op / null', () => {
    writeFocus('pane', null, '%3'); // no-op
    expect(readFocus('pane', null)).toBeNull();
    expect(store.size).toBe(0);
  });

  it('returns null when localStorage read throws (best-effort)', () => {
    globalThis.localStorage.getItem = () => {
      throw new Error('blocked');
    };
    expect(readFocus('pane', 'projA')).toBeNull();
  });

  it('does not throw when localStorage write throws (best-effort)', () => {
    globalThis.localStorage.setItem = () => {
      throw new Error('quota');
    };
    expect(() => writeFocus('pane', 'projA', '%3')).not.toThrow();
  });
});
