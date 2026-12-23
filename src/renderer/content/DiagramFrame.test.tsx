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
/** Width the (transform-free) viewport reports, for the centered width-fit. */
let stubViewportWidth = 0;

/** getBoundingClientRect of the SVG wrapper includes its CSS transform, so the
 *  stub scales the natural size by the element's own `scale(...)`. */
const appliedScale = (el: Element): number => {
  const m = /scale\(([-\d.e]+)\)/.exec((el as HTMLElement).style.transform);
  return m ? Number(m[1]) : 1;
};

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
  stubViewportWidth = 0;
  // Most suites exercise the pre-centered (natural) geometry.
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, diagramWidth: 'natural' } });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    // Only the `w-max` SVG wrapper has a natural width; any other element
    // (viewport, frame) reports 0, so measuring the wrong element fails.
    const isContent = this.className.toString().includes('w-max');
    const k = isContent ? appliedScale(this) : 1;
    const isViewport = this.className.toString().includes('cursor-grab');
    const width = isContent ? stubWidth * k : isViewport ? stubViewportWidth : 0;
    return {
      height: isContent ? stubHeight * k : stubHeight,
      width,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function frame(label = 'Mermaid', renderKey = 'k') {
  const doRender = async () => '<svg><text>node</text></svg>';
  return render(
    <DiagramFrame label={label} source="a --> b" render={doRender} renderKey={renderKey} />,
  );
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
    await waitFor(() => expect(container.querySelector('div.w-max svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(220));
  });

  it('caps auto-sizing at AUTO_MAX_HEIGHT for a diagram taller than the cap', async () => {
    stubHeight = 5000;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('div.w-max svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(600));
  });

  it('floors auto-sizing at MIN_HEIGHT for a tiny diagram', async () => {
    stubHeight = 40;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('div.w-max svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(160));
  });

  it('does NOT persist anything to localStorage merely from auto-sizing', async () => {
    stubHeight = 220;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('div.w-max svg')).not.toBeNull());
    await waitFor(() => expect(viewportHeight(container)).toBe(220));
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();
  });

  it('a manual resize establishes a persisted override that a freshly-mounted diagram picks up instead of auto-sizing', async () => {
    stubHeight = 220;
    const first = frame('Mermaid', 'k1');
    await waitFor(() => expect(first.container.querySelector('div.w-max svg')).not.toBeNull());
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
    await waitFor(() => expect(second.container.querySelector('div.w-max svg')).not.toBeNull());
    expect(viewportHeight(second.container)).toBe(370);
  });

  it('re-measures and re-auto-sizes when the diagram content changes (renderKey changes), while no override is set', async () => {
    stubHeight = 200;
    const { container, rerender } = frame('Mermaid', 'k1');
    await waitFor(() => expect(viewportHeight(container)).toBe(200));

    stubHeight = 300;
    const doRender = async () => '<svg><text>bigger</text></svg>';
    rerender(
      <DiagramFrame label="Mermaid" source="a --> b --> c" render={doRender} renderKey="k2" />,
    );
    await waitFor(() => expect(viewportHeight(container)).toBe(300));
  });
});

const zoomLabel = (c: HTMLElement): string =>
  c.querySelector('span.tabular-nums')?.textContent ?? '';
const contentEl = (c: HTMLElement): HTMLElement => c.querySelector('div.w-max') as HTMLElement;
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
    await waitFor(() => expect(r.container.querySelector('div.w-max svg')).not.toBeNull());
    return r;
  }

  it('does not intercept a plain wheel (no preventDefault, no zoom)', async () => {
    const { container } = await ready();
    const e = wheel(viewportEl(container), { deltaY: -100 });
    expect(e.defaultPrevented).toBe(false);
    expect(zoomLabel(container)).toBe('100%');
    expect(contentEl(container).style.transform).toContain('scale(4)');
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

  it('keeps the old true limits (25%..800% true = 6%..800% displayed after the /4 rebase)', async () => {
    const { container } = await ready();
    for (let i = 0; i < 80; i++) wheel(viewportEl(container), { deltaY: -100, ctrlKey: true });
    expect(zoomLabel(container)).toBe('800%');
    expect(contentEl(container).style.transform).toContain('scale(32)');
    for (let i = 0; i < 160; i++) wheel(viewportEl(container), { deltaY: 100, ctrlKey: true });
    expect(zoomLabel(container)).toBe('6%'); // 0.25 true => 6.25 displayed
    expect(contentEl(container).style.transform).toContain('scale(0.25)');
  });

  it('zoom buttons step 1.2x from the rebased 100% and Reset returns to it', async () => {
    const { container } = await ready();
    fireEvent.click(container.querySelector('[title^="Zoom in"]') as HTMLElement);
    expect(zoomLabel(container)).toBe('120%');
    fireEvent.click(container.querySelector('[title="Reset zoom"]') as HTMLElement);
    expect(zoomLabel(container)).toBe('100%');
    expect(contentEl(container).style.transform).toContain('scale(4)');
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
    await waitFor(() => expect(r.container.querySelector('div.w-max svg')).not.toBeNull());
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
    expect(outer(container).className).not.toContain('w-4/5');
    expect(isNatural(container)).toBe(false);
    expect(viewportEl(container).style.width).toBe('');
    expect(viewportEl(container).style.minWidth).toBe('');
  });

  it('the toolbar toggle overrides this instance only and resets on remount', async () => {
    const a = await ready('k1');
    const b = frame('Graphviz', 'k2');
    await waitFor(() => expect(b.container.querySelector('div.w-max svg')).not.toBeNull());
    expect(isNatural(a.container)).toBe(true);

    fireEvent.click(within(a.container).getByText('Fit width'));
    expect(isNatural(a.container)).toBe(false);
    expect(isNatural(b.container)).toBe(true); // other instance untouched
    expect(within(a.container).getByText('Centered (80%)')).toBeInTheDocument();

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

describe('DiagramFrame — centered width mode', () => {
  const outer = (c: HTMLElement): HTMLElement => c.firstElementChild as HTMLElement;

  async function ready(opts: { h?: number; w?: number; vw?: number } = {}) {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, diagramWidth: 'centered' } });
    stubHeight = opts.h ?? 300;
    stubWidth = opts.w ?? 400;
    stubViewportWidth = opts.vw ?? 800;
    const r = frame();
    await waitFor(() => expect(r.container.querySelector('div.w-max svg')).not.toBeNull());
    return r;
  }

  it('is the default setting: centered 80%-wide frame, no natural-width styling', async () => {
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    stubHeight = 300;
    stubWidth = 400;
    stubViewportWidth = 800;
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('div.w-max svg')).not.toBeNull());
    const cls = outer(container).className;
    expect(cls).toContain('mx-auto');
    expect(cls).toContain('w-4/5');
    expect(cls).toContain('max-w-full');
    expect(cls).not.toContain('w-fit');
    expect(viewportEl(container).style.width).toBe('');
  });

  it('scales the SVG to the frame width and shows the full scaled height (no cap, no resize handle)', async () => {
    // natural 400x300, frame 800 => fit 2 => full height 600... use a tall one.
    const { container } = await ready({ w: 400, h: 3000, vw: 800 });
    await waitFor(() => expect(contentEl(container).style.transform).toContain('scale(2)'));
    expect(viewportHeight(container)).toBe(6000); // 3000 * 2: above AUTO_MAX_HEIGHT and MAX_HEIGHT
    expect(container.querySelector('[title="Drag to resize"]')).toBeNull();
  });

  it('is not floored at MIN_HEIGHT either (height equals the scaled render)', async () => {
    const { container } = await ready({ w: 400, h: 40, vw: 400 });
    await waitFor(() => expect(viewportHeight(container)).toBe(40));
  });

  it('label shows the rebased fitted baseline; Reset returns to it; zoom steps from it', async () => {
    const { container } = await ready({ w: 400, h: 300, vw: 800 }); // fit 2 => 200% true => 50%
    await waitFor(() => expect(zoomLabel(container)).toBe('50%'));
    fireEvent.click(container.querySelector('[title^="Zoom in"]') as HTMLElement);
    expect(zoomLabel(container)).toBe('60%');
    fireEvent.click(container.querySelector('[title="Reset zoom"]') as HTMLElement);
    expect(zoomLabel(container)).toBe('50%');
  });

  it('a wide diagram fits down (fit < 1) and its baseline can be below 100% rebased', async () => {
    const { container } = await ready({ w: 1600, h: 800, vw: 800 }); // fit 0.5 => 12.5% => 13%
    await waitFor(() => expect(zoomLabel(container)).toBe('13%'));
    expect(viewportHeight(container)).toBe(400);
  });

  it('ctrl+wheel still zooms and plain wheel does not', async () => {
    const { container } = await ready({ w: 400, h: 300, vw: 800 });
    await waitFor(() => expect(zoomLabel(container)).toBe('50%'));
    expect(wheel(viewportEl(container), { deltaY: -100 }).defaultPrevented).toBe(false);
    expect(zoomLabel(container)).toBe('50%');
    expect(wheel(viewportEl(container), { deltaY: -100, ctrlKey: true }).defaultPrevented).toBe(
      true,
    );
    expect(zoomLabel(container)).toBe('55%');
  });

  it('toolbar cycles Centered -> Natural -> Fit -> Centered per instance, resetting the view', async () => {
    const { container } = await ready({ w: 400, h: 300, vw: 800 });
    // next from centered is Natural
    fireEvent.click(within(container).getByText('Natural size'));
    expect(outer(container).className).toContain('w-fit');
    expect(zoomLabel(container)).toBe('100%'); // natural baseline = old 400%
    fireEvent.click(within(container).getByText('Fit width'));
    expect(outer(container).className).not.toContain('w-fit');
    expect(outer(container).className).not.toContain('w-4/5');
    fireEvent.click(within(container).getByText('Centered (80%)'));
    expect(outer(container).className).toContain('w-4/5');
    expect(container.querySelector('[title="Drag to resize"]')).toBeNull();
  });
});

describe('DiagramFrame — SVG intrinsic size normalization', () => {
  async function svgOf(markup: string): Promise<SVGSVGElement> {
    const r = render(
      <DiagramFrame label="Mermaid" source="s" render={async () => markup} renderKey="n" />,
    );
    await waitFor(() => expect(r.container.querySelector('div.w-max svg')).not.toBeNull());
    return r.container.querySelector('div.w-max svg') as SVGSVGElement;
  }

  it('width=100% + inline max-width + viewBox => viewBox pixel size, max-width cleared', async () => {
    const svg = await svgOf(
      '<svg width="100%" style="max-width: 3465px" viewBox="0 0 3465.5 800"><g/></svg>',
    );
    expect(svg.getAttribute('width')).toBe('3465.5');
    expect(svg.getAttribute('height')).toBe('800');
    expect(svg.style.maxWidth).toBe('');
  });

  it('no viewBox: falls back to the inline max-width', async () => {
    const svg = await svgOf('<svg width="100%" style="max-width: 1200px"><g/></svg>');
    expect(svg.getAttribute('width')).toBe('1200');
    expect(svg.style.maxWidth).toBe('');
  });

  it('already-absolute width/height (Graphviz px or pt) is left untouched', async () => {
    const pt = await svgOf(
      '<svg width="320pt" height="200pt" viewBox="0 0 9999 9999" style="max-width: 50px"><g/></svg>',
    );
    expect(pt.getAttribute('width')).toBe('320pt');
    expect(pt.getAttribute('height')).toBe('200pt');
    const px = await svgOf('<svg width="320" height="200" viewBox="0 0 9 9"><g/></svg>');
    expect(px.getAttribute('width')).toBe('320');
    expect(px.getAttribute('height')).toBe('200');
  });
});

describe('DiagramFrame — what is shown while rendering again, a failed render, and the Source disclosure', () => {
  /** A render the test settles by hand. */
  function deferred(): { render: () => Promise<string>; resolve: (svg: string) => void; reject: (e: Error) => void } {
    let resolve!: (svg: string) => void;
    let reject!: (e: Error) => void;
    const p = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { render: () => p, resolve, reject };
  }

  it('keeps the drawn diagram on screen while it renders again (no "Rendering…" collapse), then shows the new one', async () => {
    const first = deferred();
    const { container, rerender } = render(
      <DiagramFrame label="Mermaid" source="a --> b" render={first.render} renderKey="k1" />,
    );
    expect(container.textContent).toContain('Rendering…');
    await act(async () => first.resolve('<svg><text>old</text></svg>'));
    await waitFor(() => expect(container.querySelector('svg text')?.textContent).toBe('old'));

    const second = deferred();
    rerender(<DiagramFrame label="Mermaid" source="a --> c" render={second.render} renderKey="k2" />);
    expect(container.textContent).not.toContain('Rendering…');
    expect(container.querySelector('.cursor-grab svg text')?.textContent).toBe('old');
    await act(async () => second.resolve('<svg><text>new</text></svg>'));
    await waitFor(() => expect(container.querySelector('.cursor-grab svg text')?.textContent).toBe('new'));
  });

  it('keeps a failed render (its error and source) on screen while it renders again', async () => {
    const first = deferred();
    const { container, rerender } = render(
      <DiagramFrame label="Mermaid" source="bad one" render={first.render} renderKey="k1" />,
    );
    await act(async () => first.reject(new Error('Parse error')));
    await waitFor(() => expect(container.textContent).toContain('Mermaid render failed.'));

    const second = deferred();
    rerender(<DiagramFrame label="Mermaid" source="bad two" render={second.render} renderKey="k2" />);
    expect(container.textContent).not.toContain('Rendering…');
    expect(container.textContent).toContain('Mermaid render failed.');
    await act(async () => second.reject(new Error('Still bad')));
    await waitFor(() => expect(container.textContent).toContain('Still bad'));
  });

  it('a failed render shows the error and the diagram source, with no Source toggle', async () => {
    const failing = async (): Promise<string> => {
      throw new Error('syntax error in line 1');
    };
    const { container, queryByRole } = render(
      <DiagramFrame label="Graphviz" source="digraph { a -> " render={failing} renderKey="k" />,
    );
    await waitFor(() => expect(container.textContent).toContain('Graphviz render failed.'));
    expect(container.textContent).toContain('syntax error in line 1');
    expect(container.querySelector('[data-diagram-source]')?.textContent).toBe('digraph { a -> ');
    expect(queryByRole('button', { name: 'Source' })).toBeNull();
  });

  it('the Source toggle is a disclosure (aria-expanded follows it)', async () => {
    const { getByRole, container } = frame();
    await waitFor(() => expect(container.querySelector('.cursor-grab svg')).not.toBeNull());
    const toggle = getByRole('button', { name: 'Source' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(getByRole('button', { name: 'Hide source' })).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector('pre')?.textContent).toBe('a --> b');
  });

  it('the pan viewport does not start a text selection', async () => {
    const { container } = frame();
    await waitFor(() => expect(container.querySelector('.cursor-grab svg')).not.toBeNull());
    expect(container.querySelector('.cursor-grab')).toHaveClass('select-none');
  });
});
