// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { DEFAULT_SETTINGS } from '@shared/settings';
import { useSettingsStore } from '../settings';
import { DiagramFrame } from './DiagramFrame';

const HEIGHT_KEY = 'ac:diagramHeight';

/** Controls what every element reports as its own natural height for the
 *  duration of a test — jsdom never lays anything out for real, so the
 *  auto-size effect (which reads `contentRef.current.getBoundingClientRect()
 *  .height`) needs a stand-in. Other DiagramFrame call sites also read
 *  `getBoundingClientRect` (e.g. the wheel-zoom handler), but none of those
 *  paths run in these tests. */
let stubHeight = 0;
let stubWidth = 0;

beforeEach(() => {
  // This runner's jsdom lacks a working localStorage; provide a fresh
  // in-memory one (same pattern as beads.test.tsx) so the persisted-override
  // read/write path behaves like the real app.
  const mem = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size;
    },
  });
  stubHeight = 0;
  stubWidth = 0;
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      // Only the `w-max` SVG wrapper has a natural width; any other element
      // (viewport, frame) reports 0, so measuring the wrong element fails.
      const width = this.className.toString().includes('w-max') ? stubWidth : 0;
      return {
        height: stubHeight,
        width,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function frame(label = 'Mermaid', renderKey = 'k') {
  const doRender = async () => '<svg><text>node</text></svg>';
  return render(<DiagramFrame label={label} source="a --> b" render={doRender} renderKey={renderKey} />);
}

/** The viewport div is the one with the inline `height` style (its sibling,
 *  the content div, has no inline height — it sizes to its own content). */
function viewportHeight(container: HTMLElement): number {
  const el = container.querySelector('div[style*="height"]') as HTMLElement;
  return Number(el.style.height.replace('px', ''));
}

describe('DiagramFrame — content-based auto-sizing', () => {
  it('auto-sizes the viewport to the diagram’s own natural rendered height when no override is stored', async () => {
    stubHeight = 220;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(220));
  });

  it('caps auto-sizing at AUTO_MAX_HEIGHT for a diagram taller than the cap', async () => {
    stubHeight = 5000;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(600));
  });

  it('floors auto-sizing at MIN_HEIGHT for a tiny diagram', async () => {
    stubHeight = 40;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(160));
  });

  it('does NOT persist anything to localStorage merely from auto-sizing', async () => {
    stubHeight = 220;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(220));
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();
  });

  it('a manual resize establishes a persisted override that a freshly-mounted diagram picks up instead of auto-sizing', async () => {
    stubHeight = 220;
    const first = frame('Mermaid', 'k1');
    await waitFor(() => expect(first.container.querySelector('svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(first.container)).toBe(220));

    const handle = first.container.querySelector('[title="Drag to resize"]') as HTMLElement;
    fireEvent.pointerDown(handle, { clientY: 0 });
    fireEvent.pointerMove(handle, { clientY: 150 }); // drag down 150px -> 220 + 150 = 370
    fireEvent.pointerUp(handle);
    expect(viewportHeight(first.container)).toBe(370);
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('370');

    // A second, independent diagram instance — even though ITS own natural
    // content height differs (40px) — starts from the persisted override,
    // not from auto-sizing to its own (much smaller) content.
    stubHeight = 40;
    const second = frame('Graphviz', 'k2');
    await waitFor(() => expect(second.container.querySelector('svg')).not.toBeNull());
    expect(viewportHeight(second.container)).toBe(370);
  });

  it('re-measures and re-auto-sizes when the diagram content changes (renderKey changes), while no override is set', async () => {
    stubHeight = 200;
    const { container, rerender } = frame('Mermaid', 'k1');
    await waitFor(() => expect(viewportHeight(container)).toBe(200));

    stubHeight = 300;
    const doRender = async () => '<svg><text>bigger</text></svg>';
    rerender(<DiagramFrame label="Mermaid" source="a --> b --> c" render={doRender} renderKey="k2" />);
    await waitFor(() => expect(viewportHeight(container)).toBe(300));
  });
});

const zoomLabel = (c: HTMLElement): string =>
  c.querySelector('span.tabular-nums')?.textContent ?? '';
const viewportEl = (c: HTMLElement): HTMLElement =>
  c.querySelector('div[style*="height"]') as HTMLElement;

function wheel(el: HTMLElement, init: WheelEventInit): WheelEvent {
  const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
  act(() => {
    el.dispatchEvent(e);
  });
  return e;
}

describe('DiagramFrame — wheel zoom needs Ctrl/Cmd (TP3)', () => {
  async function ready() {
    const r = frame();
    await waitFor(() => expect(r.container.querySelector('svg')).not.toBeNull());
    return r;
  }

  it('does not intercept a plain wheel (no preventDefault, no zoom)', async () => {
    const { container } = await ready();
    const e = wheel(viewportEl(container), { deltaY: -100 });
    expect(e.defaultPrevented).toBe(false);
    expect(zoomLabel(container)).toBe('100%');
  });

  it('ctrl+wheel zooms and prevents default', async () => {
    const { container } = await ready();
    const e = wheel(viewportEl(container), { deltaY: -100, ctrlKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(zoomLabel(container)).toBe('110%');
  });

  it('meta+wheel zooms (out) and prevents default', async () => {
    const { container } = await ready();
    const e = wheel(viewportEl(container), { deltaY: 100, metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(zoomLabel(container)).toBe('91%');
  });

  it('keeps the 25%..800% clamps', async () => {
    const { container } = await ready();
    for (let i = 0; i < 60; i++) wheel(viewportEl(container), { deltaY: -100, ctrlKey: true });
    expect(zoomLabel(container)).toBe('800%');
    for (let i = 0; i < 120; i++) wheel(viewportEl(container), { deltaY: 100, ctrlKey: true });
    expect(zoomLabel(container)).toBe('25%');
  });

  it('zoom button tooltips state the modifier', async () => {
    const { container } = await ready();
    expect(container.querySelector('[title^="Zoom in"]')?.getAttribute('title')).toContain(
      'Ctrl/Cmd',
    );
    expect(container.querySelector('[title^="Zoom out"]')?.getAttribute('title')).toContain(
      'Ctrl/Cmd',
    );
  });
});

describe('DiagramFrame — width mode (TP4)', () => {
  const outer = (c: HTMLElement): HTMLElement => c.firstElementChild as HTMLElement;
  const isNatural = (c: HTMLElement): boolean => outer(c).className.includes('w-fit');

  async function ready(key = 'k') {
    stubHeight = 220;
    stubWidth = 300;
    const r = frame('Mermaid', key);
    await waitFor(() => expect(r.container.querySelector('svg')).not.toBeNull());
    return r;
  }

  it('defaults to natural: frame is w-fit/max-w-full and the viewport is sized to the SVG', async () => {
    const { container } = await ready();
    expect(isNatural(container)).toBe(true);
    expect(outer(container).className).toContain('max-w-full');
    // Clamped form: a fixed width capped at the column (a minWidth of the natural
    // width would override maxWidth and let a wide diagram overflow the column).
    await waitFor(() => expect(viewportEl(container).style.width).toBe('300px'));
    expect(viewportEl(container).style.maxWidth).toBe('100%');
    expect(viewportEl(container).style.minWidth).toBe('100%');
  });

  it('follows the diagramWidth setting (fit fills the column)', async () => {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, diagramWidth: 'fit' } });
    const { container } = await ready();
    expect(isNatural(container)).toBe(false);
    expect(viewportEl(container).style.width).toBe('');
    expect(viewportEl(container).style.minWidth).toBe('');
  });

  it('the toolbar toggle overrides this instance only and resets on remount', async () => {
    const a = await ready('k1');
    const b = frame('Graphviz', 'k2');
    await waitFor(() => expect(b.container.querySelector('svg')).not.toBeNull());
    expect(isNatural(a.container)).toBe(true);

    fireEvent.click(within(a.container).getByText('Fit width'));
    expect(isNatural(a.container)).toBe(false);
    expect(isNatural(b.container)).toBe(true); // other instance untouched
    expect(within(a.container).getByText('Natural size')).toBeInTheDocument();

    a.unmount();
    const again = await ready('k1');
    expect(isNatural(again.container)).toBe(true);
  });

  it('an override wins over a changing setting', async () => {
    const { container } = await ready();
    fireEvent.click(within(container).getByText('Fit width'));
    act(() => {
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, diagramWidth: 'natural' } });
    });
    expect(isNatural(container)).toBe(false);
  });
});
