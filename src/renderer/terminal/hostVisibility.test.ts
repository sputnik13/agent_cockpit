// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { isHostVisible } from './hostVisibility';

function sized(w: number, h: number): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: w, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: h, configurable: true });
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('isHostVisible', () => {
  it('is false for null, detached, and zero-size hosts', () => {
    expect(isHostVisible(null)).toBe(false);
    const detached = document.createElement('div');
    Object.defineProperty(detached, 'clientWidth', { value: 10 });
    Object.defineProperty(detached, 'clientHeight', { value: 10 });
    expect(isHostVisible(detached)).toBe(false);
    expect(isHostVisible(sized(0, 10))).toBe(false);
    expect(isHostVisible(sized(10, 0))).toBe(false);
  });
  it('is true for an attached, laid-out host', () => {
    expect(isHostVisible(sized(10, 10))).toBe(true);
  });
});
