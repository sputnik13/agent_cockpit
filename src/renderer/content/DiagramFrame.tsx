import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../ui';
import type { DiagramWidth } from '@shared/settings';
import { useSettingsStore } from '../settings';
import { FitIcon, MinusIcon, PlusIcon } from '../ui/icons';

/**
 * Shared chrome for inline diagram renderers (mermaid, graphviz). It owns the
 * async render lifecycle (loading/error/ok), the Source toggle, and the
 * zoom/pan viewport. The concrete renderer is injected as `render`, an async
 * function returning a **already-sanitized** SVG string (the caller is
 * responsible for DOMPurify, since the safe profile differs per source). The
 * render re-runs whenever `renderKey` changes.
 */
interface DiagramFrameProps {
  /** Toolbar label, e.g. "Mermaid" / "Graphviz". */
  label: string;
  /** The diagram source, shown by the Source toggle. */
  source: string;
  /** Produce a sanitized SVG string (or throw with a useful message). */
  render: () => Promise<string>;
  /** Re-run `render` whenever this changes (e.g. source, or source+scheme). */
  renderKey: string;
  /** Extra class on the element holding the SVG (Graphviz's scheme colours key on it). */
  contentClassName?: string;
}

type RenderState =
  | { kind: 'loading' }
  | { kind: 'ok'; svg: string }
  | { kind: 'error'; message: string };

// Zoom model (rebased). The user found renders illegible until max zoom, so
// the OLD 400% is now the NEW 100%:
//   displayed % = round(trueMagnification * 100 / ZOOM_REBASE)
// where trueMagnification is relative to the diagram's natural rendered size.
// - natural / fit: the SVG is not width-fitted, so view.scale IS the true
//   magnification. Default/Reset is view.scale = ZOOM_REBASE (4) => "100%".
//   The old true limits (25%..800%) are kept: scale 0.25..32 (=> 6%..800%
//   displayed). 1.1 per wheel notch / 1.2 per button click => ~51 wheel notches
//   (or ~27 clicks) span the whole range, which feels sensible.
// - centered: the content is first scaled by a width-fit factor (frame width /
//   natural width), so true = fit * view.scale and view.scale is relative to
//   the fitted baseline (Reset = 1, label may be above or below 100%). The same
//   true limits apply (view.scale clamps to MIN/MAX_TRUE / fit, always
//   containing the baseline 1).
const ZOOM_REBASE = 4;
const MIN_TRUE_SCALE = 0.25;
const MAX_TRUE_SCALE = 32;
const WIDTH_CYCLE: DiagramWidth[] = ['centered', 'natural', 'fit'];
const NEXT_WIDTH_LABEL: Record<DiagramWidth, string> = {
  centered: 'Centered (80%)',
  natural: 'Natural size',
  fit: 'Fit width',
};
const NEXT_WIDTH_TITLE: Record<DiagramWidth, string> = {
  centered: 'Center at 80% width, full height (this diagram only)',
  natural: 'Use the natural diagram width (this diagram only)',
  fit: 'Fill the panel width (this diagram only)',
};
const defaultView = (mode: DiagramWidth): { scale: number; x: number; y: number } => ({
  scale: mode === 'centered' ? 1 : ZOOM_REBASE,
  x: 0,
  y: 0,
});
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

// By default the viewport auto-sizes to the diagram's own natural rendered
// height (clamped to AUTO_MAX_HEIGHT) — small diagrams (a 3-node flowchart)
// no longer pay for a fixed-size box they don't need, matching how GitHub
// renders inline diagrams at their natural size. Large diagrams still need a
// bound (an unbounded viewport could blow out the panel), so auto-sizing caps
// at AUTO_MAX_HEIGHT; the drag handle still lets a user manually resize past
// that cap (up to MAX_HEIGHT) for a diagram that genuinely needs more room.
// A manual resize is persisted (applies to every diagram and across
// sessions, since "I want more room" is usually a lasting preference) and,
// once set, takes precedence over auto-sizing until the value is cleared
// from localStorage.
const DIAGRAM_HEIGHT_KEY = 'ac:diagramHeight';
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 2000;
const DEFAULT_HEIGHT = 360;
const AUTO_MAX_HEIGHT = 600;

/** A persisted MANUAL override, or `null` if the user has never resized (i.e.
 *  this diagram should auto-size to its own content). */
function readHeightOverride(): number | null {
  try {
    const raw = localStorage.getItem(DIAGRAM_HEIGHT_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= MIN_HEIGHT && n <= MAX_HEIGHT ? n : null;
  } catch {
    return null;
  }
}

const isPx = (v: string | null): boolean => v !== null && /^\s*[\d.]+(px|pt)?\s*$/.test(v);

/** Give an SVG explicit pixel width/height; see the layout effect that calls it. */
export function normalizeSvgSize(svg: SVGSVGElement): void {
  if (isPx(svg.getAttribute('width')) && isPx(svg.getAttribute('height'))) return;
  let w: number | null = null;
  let h: number | null = null;
  const vb = svg
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vb && vb.length === 4 && vb[2]! > 0 && vb[3]! > 0) {
    w = vb[2]!;
    h = vb[3]!;
  } else {
    const mw = /max-width:\s*([\d.]+)px/.exec(svg.getAttribute('style') ?? '');
    if (mw) w = Number(mw[1]);
    else if (isPx(svg.getAttribute('width')))
      w =
        parseFloat(svg.getAttribute('width')!) *
        (svg.getAttribute('width')!.includes('pt') ? 4 / 3 : 1);
    if (isPx(svg.getAttribute('height'))) h = parseFloat(svg.getAttribute('height')!);
    else {
      try {
        const bb = svg.getBBox();
        if (bb.width > 0 && bb.height > 0) {
          h = w ? (bb.height * w) / bb.width : bb.height;
          w = w ?? bb.width;
        }
      } catch {
        /* no layout (jsdom) */
      }
    }
  }
  if (!w) return;
  svg.setAttribute('width', String(w));
  if (h) svg.setAttribute('height', String(h));
  else svg.removeAttribute('height');
  svg.style.maxWidth = '';
  if (svg.style.width.endsWith('%')) svg.style.width = '';
}

export function DiagramFrame({ label, source, render, renderKey, contentClassName }: DiagramFrameProps): JSX.Element {
  const [state, setState] = useState<RenderState>({ kind: 'loading' });
  const [showSource, setShowSource] = useState(false);
  // Read once per mount: a manual override (if any) is the fixed starting
  // height; otherwise start at DEFAULT_HEIGHT as a placeholder until the
  // layout effect below measures the diagram's own natural height and
  // corrects it (before paint, so there's no visible flash).
  const heightOverrideRef = useRef<number | null>(readHeightOverride());
  const [height, setHeight] = useState<number>(() => heightOverrideRef.current ?? DEFAULT_HEIGHT);
  // Width: per-instance override (not persisted) over the app setting.
  const settingWidth = useSettingsStore((s) => s.settings.diagramWidth);
  const [widthOverride, setWidthOverride] = useState<DiagramWidth | null>(null);
  const widthMode: DiagramWidth = widthOverride ?? settingWidth ?? 'centered';
  const centered = widthMode === 'centered';
  const widthModeRef = useRef(widthMode);
  widthModeRef.current = widthMode;
  const [view, setView] = useState(() => defaultView(widthMode));
  // Unscaled (scale 1) layout size of the diagram, and the viewport's width.
  const [naturalWidth, setNaturalWidth] = useState<number | null>(null);
  const [naturalHeight, setNaturalHeight] = useState<number | null>(null);
  const [frameWidth, setFrameWidth] = useState<number | null>(null);
  // Width-fit factor (centered only): scale the diagram to fill the frame.
  const fit = centered && naturalWidth && frameWidth ? frameWidth / naturalWidth : 1;
  const totalScale = fit * view.scale;
  // Transform scale currently applied to the content, so a measured
  // getBoundingClientRect (which includes the transform) can be un-scaled.
  const appliedScaleRef = useRef(totalScale);
  appliedScaleRef.current = totalScale;
  const trueMin = MIN_TRUE_SCALE / fit;
  const trueMax = MAX_TRUE_SCALE / fit;
  const minScale = centered ? Math.min(trueMin, 1) : MIN_TRUE_SCALE;
  const maxScale = centered ? Math.max(trueMax, 1) : MAX_TRUE_SCALE;
  const zoomLimits = useRef({ minScale, maxScale });
  zoomLimits.current = { minScale, maxScale };
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ sx: number; sy: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ sy: number; h: number } | null>(null);
  // Hold the latest render closure in a ref so the effect depends only on
  // `renderKey` (not the closure identity, which changes every render).
  const renderRef = useRef(render);
  renderRef.current = render;

  useEffect(() => {
    let active = true;
    // What is shown (the drawn diagram, or the error and source) stays until the new render settles (a scheme
    // change, an edited source): dropping it to "Rendering…" collapsed the frame and moved whatever was below it
    // (a reader scrolled up in an agent transcript). Only a first render starts at "Rendering…".
    setView(defaultView(widthModeRef.current));
    void (async () => {
      try {
        const svg = await renderRef.current();
        if (active) setState({ kind: 'ok', svg });
      } catch (err) {
        if (active)
          setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => {
      active = false;
    };
  }, [renderKey]);

  // Non-passive wheel listener: only a Ctrl/Cmd+wheel (which also carries
  // trackpad pinch, delivered as ctrlKey wheel events) zooms toward the cursor
  // and is preventDefault-ed. A plain wheel is never intercepted, so scrolling
  // the surrounding document keeps working over a diagram.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || state.kind !== 'ok') return;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      setView((v) => {
        const { minScale: lo, maxScale: hi } = zoomLimits.current;
        const next = clamp(v.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), lo, hi);
        const k = next / v.scale;
        return { scale: next, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [state.kind]);

  const zoomBy = (factor: number): void =>
    setView((v) => {
      const el = viewportRef.current;
      const cx = el ? el.clientWidth / 2 : 0;
      const cy = el ? el.clientHeight / 2 : 0;
      const { minScale: lo, maxScale: hi } = zoomLimits.current;
      const next = clamp(v.scale * factor, lo, hi);
      const k = next / v.scale;
      return { scale: next, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
    });

  // Normalize the rendered SVG's intrinsic size BEFORE any measuring below.
  // Mermaid emits `width="100%" style="max-width: Npx" viewBox=...`; inside the
  // shrink-to-fit `w-max` wrapper a percentage width collapses to the 300px
  // replaced-element default, so natural size would be measured ~300px wide.
  // Give it explicit pixel width/height (viewBox, else inline max-width, else
  // getBBox) and drop the max-width/percent-width styles. An svg that already
  // has pixel width and height (Graphviz) is left untouched.
  useLayoutEffect(() => {
    if (state.kind !== 'ok') return;
    const svg = contentRef.current?.querySelector('svg');
    if (svg) normalizeSvgSize(svg);
  }, [state]);

  // Auto-size to the diagram's own natural rendered height, unless a manual
  // override is already in effect. Runs as a layout effect (synchronously
  // before paint) so the DEFAULT_HEIGHT placeholder never actually flashes.
  // `contentRef` is the absolutely-positioned SVG wrapper, so its own layout
  // size is unaffected by the ancestor viewport's (possibly still-stale)
  // height — measuring it here is accurate regardless of the height in
  // effect at the moment of measurement. Re-runs on every successful render
  // (e.g. a source/theme change), so auto-sized diagrams keep tracking their
  // own content.
  useLayoutEffect(() => {
    if (state.kind !== 'ok') return;
    const h = contentRef.current?.getBoundingClientRect().height;
    const natural = h ? h / appliedScaleRef.current : 0;
    if (natural > 0) {
      setNaturalHeight(natural);
      if (heightOverrideRef.current === null) {
        setHeight(Math.round(clamp(natural, MIN_HEIGHT, AUTO_MAX_HEIGHT)));
      }
    }
  }, [state]);

  // Natural width: the SVG wrapper is `w-max`, so its own width is the diagram's
  // rendered width regardless of the (possibly still-narrow) frame.
  useLayoutEffect(() => {
    if (state.kind !== 'ok') return;
    const w = contentRef.current?.getBoundingClientRect().width;
    // The wrapper's rect includes its transform; un-scale to the natural size.
    if (w && w > 0) setNaturalWidth(Math.ceil(w / appliedScaleRef.current));
  }, [state]);

  // Viewport width, for the centered width-fit factor; tracks column resizes.
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (state.kind !== 'ok' || !el) return;
    const measure = (): void => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setFrameWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state.kind]);

  // A width-mode change (setting or toolbar) restarts from that mode's baseline.
  const prevModeRef = useRef(widthMode);
  useLayoutEffect(() => {
    if (prevModeRef.current === widthMode) return;
    prevModeRef.current = widthMode;
    setView(defaultView(widthMode));
  }, [widthMode]);

  const onResizeDown = (e: React.PointerEvent): void => {
    e.preventDefault();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    resizeRef.current = { sy: e.clientY, h: height };
  };
  const onResizeMove = (e: React.PointerEvent): void => {
    const r = resizeRef.current;
    if (!r) return;
    const next = Math.round(clamp(r.h + (e.clientY - r.sy), MIN_HEIGHT, MAX_HEIGHT));
    // A manual drag establishes (or updates) the persisted override, which
    // takes over from auto-sizing — for this diagram immediately, and for
    // every OTHER diagram on its next mount (matching the pre-existing
    // "applies across every diagram and across sessions" persistence model).
    heightOverrideRef.current = next;
    setHeight(next);
    try {
      localStorage.setItem(DIAGRAM_HEIGHT_KEY, String(next));
    } catch {
      /* no localStorage in this environment */
    }
  };
  const endResize = (): void => {
    resizeRef.current = null;
  };

  const onPointerDown = (e: React.PointerEvent): void => {
    (e.target as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = { sx: e.clientX, sy: e.clientY, x: view.x, y: view.y };
  };
  const onPointerMove = (e: React.PointerEvent): void => {
    const d = dragRef.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.x + (e.clientX - d.sx), y: d.y + (e.clientY - d.sy) }));
  };
  const endDrag = (): void => {
    dragRef.current = null;
  };

  const nextWidth = WIDTH_CYCLE[(WIDTH_CYCLE.indexOf(widthMode) + 1) % WIDTH_CYCLE.length]!;
  // Centered shows the FULL scaled render (no cap, no inner vertical scroll).
  const viewportHeight = centered && naturalHeight ? Math.ceil(naturalHeight * fit) : height;

  return (
    <div
      className={cn(
        'overflow-hidden rounded border border-edge bg-panel',
        widthMode === 'natural' && 'w-fit max-w-full',
        centered && 'mx-auto w-4/5 max-w-full',
      )}
    >
      <div className="flex items-center justify-between border-b border-edge bg-bg px-2 py-1 text-[11px] text-dim">
        <span>{label}</span>
        <div className="flex items-center gap-1">
          {state.kind === 'ok' && (
            <>
              <button
                type="button"
                className="px-1 hover:text-fg"
                title="Zoom out (Ctrl/Cmd + wheel)"
                aria-label="Zoom out (Ctrl/Cmd + wheel)"
                onClick={() => zoomBy(1 / 1.2)}
              >
                <MinusIcon size={12} />
              </button>
              <span className="tabular-nums">{Math.round((totalScale * 100) / ZOOM_REBASE)}%</span>
              <button
                type="button"
                className="px-1 hover:text-fg"
                title="Zoom in (Ctrl/Cmd + wheel)"
                aria-label="Zoom in (Ctrl/Cmd + wheel)"
                onClick={() => zoomBy(1.2)}
              >
                <PlusIcon size={12} />
              </button>
              <button
                type="button"
                className="px-1 hover:text-fg"
                title="Reset zoom"
                aria-label="Reset zoom"
                onClick={() => setView(defaultView(widthMode))}
              >
                <FitIcon size={12} />
              </button>
            </>
          )}
          {state.kind === 'ok' && (
            <button
              className="px-1 hover:text-fg"
              title={NEXT_WIDTH_TITLE[nextWidth]}
              onClick={() => setWidthOverride(nextWidth)}
            >
              {NEXT_WIDTH_LABEL[nextWidth]}
            </button>
          )}
          {state.kind !== 'error' && (
            <button className="px-1 hover:text-fg" aria-expanded={showSource} onClick={() => setShowSource((s) => !s)}>
              {showSource ? 'Hide source' : 'Source'}
            </button>
          )}
        </div>
      </div>
      {showSource && state.kind !== 'error' && (
        <pre className="m-0 whitespace-pre-wrap bg-bg p-2 text-[12px] text-dim">{source}</pre>
      )}
      {state.kind === 'loading' && <div className="p-3 text-[12px] text-dim">Rendering…</div>}
      {state.kind === 'error' && (
        <div className="px-2 py-2 text-[11px] text-removed">
          <strong>{label} render failed.</strong>
          <pre className="m-0 mt-1 whitespace-pre-wrap">{state.message}</pre>
        </div>
      )}
      {/* A failed diagram is read as its source. */}
      {state.kind === 'error' && (
        <pre className="m-0 whitespace-pre-wrap border-t border-edge bg-bg p-2 text-[12px] text-dim" data-diagram-source>
          {source}
        </pre>
      )}
      {state.kind === 'ok' && (
        <>
          <div
            ref={viewportRef}
            // A drag pans the diagram: it must not also select the SVG's text and what surrounds it.
            className="relative cursor-grab select-none overflow-hidden active:cursor-grabbing"
            style={{
              height: `${viewportHeight}px`,
              ...(widthMode === 'natural' && naturalWidth !== null
                ? { width: `${naturalWidth}px`, minWidth: '100%', maxWidth: '100%' }
                : {}),
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerLeave={endDrag}
          >
            <div
              ref={contentRef}
              className={cn('absolute left-0 top-0 w-max origin-top-left p-2 [&_svg]:max-w-none', contentClassName)}
              style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${totalScale})` }}
              // SVG is renderer-generated and DOMPurify-sanitized by the caller's `render`.
              dangerouslySetInnerHTML={{ __html: state.svg }}
            />
          </div>
          {/* Drag to resize the viewport height (persisted across diagrams). */}
          {!centered && (
            <div
              className="flex h-2 cursor-row-resize items-center justify-center border-t border-edge bg-bg hover:bg-panel-2"
              title="Drag to resize"
              onPointerDown={onResizeDown}
              onPointerMove={onResizeMove}
              onPointerUp={endResize}
              onPointerLeave={endResize}
            >
              <span className="h-0.5 w-8 rounded bg-dim" />
            </div>
          )}
        </>
      )}
    </div>
  );
}
