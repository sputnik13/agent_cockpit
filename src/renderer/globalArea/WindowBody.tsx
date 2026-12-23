/**
 * The window body, split once (docs/design/ui-global-area.md, "Structure" and "Sizing"): the project area (today's
 * workbench, or the welcome) and the All projects area beside it, with a sash between them.
 *
 * - The area has a fixed size in px (a width at the right or left, a height at the bottom); the project area takes
 *   the rest, so a window resize changes only the project area. The area never leaves the project area under its
 *   minimum (720 by 360 px); it gives up size first, down to its own minimum.
 * - Showing, hiding and resizing are instant: to the project area each is one resize of its container, the same as a
 *   window resize (each visible terminal reports its new size once, through its own ResizeObserver; a hidden or 0 by
 *   0 host never sizes). Nothing is animated.
 * - Hidden means not laid out but still mounted (`display: none`).
 * - Which area holds the keyboard is the document's focus; it is mirrored on the body as `data-keyboard-area` for the
 *   focused-area accent rule only.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { cn } from '../ui';
import { GlobalArea } from './GlobalArea';
import { GLOBAL_AREA_ATTR, GLOBAL_AREA_ID, isInGlobalArea, noteFocusFrom } from './areaFocus';
import { restoreGlobalAreaDefaultSize, setGlobalAreaSize, useGlobalAreaStore } from './globalAreaStore';
import {
  AREA_KEY_STEP,
  AREA_MIN_HEIGHT,
  AREA_MIN_WIDTH,
  areaMaxSize,
  effectiveAreaSize,
  isSideways,
  type AreaSide,
} from './record';

/** The sash's new size for a key, or null when the key is not one of its own. Right side: Left grows the area. */
export function sashKeySize(side: AreaSide, key: string, size: number, min: number, max: number): number | null {
  const grow = side === 'right' ? 'ArrowLeft' : side === 'left' ? 'ArrowRight' : 'ArrowUp';
  const shrink = side === 'right' ? 'ArrowRight' : side === 'left' ? 'ArrowLeft' : 'ArrowDown';
  if (key === grow) return Math.min(max, size + AREA_KEY_STEP);
  if (key === shrink) return Math.max(min, size - AREA_KEY_STEP);
  if (key === 'Home') return min;
  if (key === 'End') return Number.isFinite(max) ? max : null;
  return null;
}

/** The size a drag reaches: the start size plus the pointer's travel towards the project area. */
export function sashDragSize(side: AreaSide, startSize: number, start: { x: number; y: number }, at: { x: number; y: number }): number {
  if (side === 'right') return startSize + (start.x - at.x);
  if (side === 'left') return startSize + (at.x - start.x);
  return startSize + (start.y - at.y);
}

function AreaSash({ side, size, max, onDragSize }: { side: AreaSide; size: number; max: number; onDragSize: (px: number | null) => void }): JSX.Element {
  const min = isSideways(side) ? AREA_MIN_WIDTH : AREA_MIN_HEIGHT;
  const drag = useRef<{ start: { x: number; y: number }; size: number; last: number } | null>(null);
  const clamp = (px: number): number => Math.round(Math.min(max, Math.max(min, px)));
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { start: { x: e.clientX, y: e.clientY }, size, last: size };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d) return;
    d.last = clamp(sashDragSize(side, d.size, d.start, { x: e.clientX, y: e.clientY }));
    onDragSize(d.last);
  };
  const endDrag = (): void => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    onDragSize(null);
    // Saved once, when the drag ends.
    if (d.last !== d.size) setGlobalAreaSize(d.last);
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      restoreGlobalAreaDefaultSize();
      return;
    }
    const next = sashKeySize(side, e.key, size, min, max);
    if (next === null) return;
    e.preventDefault();
    setGlobalAreaSize(next);
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize the All projects area"
      aria-orientation={isSideways(side) ? 'vertical' : 'horizontal'}
      aria-controls={GLOBAL_AREA_ID}
      aria-valuenow={size}
      aria-valuemin={min}
      {...(Number.isFinite(max) ? { 'aria-valuemax': max } : {})}
      data-area-sash
      title="Drag to resize; double-click to restore the default size"
      className={cn(
        'shrink-0 bg-edge-strong outline-none hover:bg-accent focus-visible:bg-accent',
        isSideways(side) ? 'w-[3px] cursor-col-resize' : 'h-[3px] cursor-row-resize',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => restoreGlobalAreaDefaultSize()}
      onKeyDown={onKeyDown}
    />
  );
}

export function WindowBody({ children, projectLandmark = true }: { children: ReactNode; projectLandmark?: boolean }): JSX.Element {
  const shown = useGlobalAreaStore((s) => s.shown);
  const side = useGlobalAreaStore((s) => s.side);
  const width = useGlobalAreaStore((s) => s.width);
  const height = useGlobalAreaStore((s) => s.height);
  const bodyRef = useRef<HTMLDivElement>(null);
  // The body's length along the split (its width beside, its height at the bottom); 0 until measured.
  const [extent, setExtent] = useState(0);
  const [dragSize, setDragSize] = useState<number | null>(null);
  const [keyboardArea, setKeyboardArea] = useState<'project' | 'global' | null>(null);
  const sideways = isSideways(side);
  // The area's dock mounts the first time the area is shown and then stays mounted while hidden (a list position
  // survives hiding). Until then nothing of it exists: a first launch with the area hidden builds no second dock.
  const [everShown, setEverShown] = useState(shown);
  if (shown && !everShown) setEverShown(true);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      // A body with no box (not laid out) is no observation.
      if (!r || r.width === 0 || r.height === 0) return;
      setExtent(sideways ? r.width : r.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [sideways]);

  const max = areaMaxSize(side, extent);
  const size = effectiveAreaSize(side, dragSize ?? (sideways ? width : height), extent);
  const areaFirst = side === 'left';

  const project = (
    <div
      key="project"
      {...(projectLandmark ? { role: 'main', 'aria-label': 'Project workspace' } : {})}
      data-project-area
      className="min-h-0 min-w-0 flex-1"
    >
      {children}
    </div>
  );
  const sash = shown ? <AreaSash key="sash" side={side} size={size} max={max} onDragSize={setDragSize} /> : null;
  const area = (
    <aside
      key="area"
      id={GLOBAL_AREA_ID}
      aria-label="All projects"
      {...{ [GLOBAL_AREA_ATTR]: '' }}
      data-area-side={side}
      hidden={!shown}
      style={shown ? (sideways ? { width: size } : { height: size }) : { display: 'none' }}
      className="min-h-0 min-w-0 shrink-0 bg-panel"
    >
      {everShown ? <GlobalArea /> : null}
    </aside>
  );

  return (
    <div
      ref={bodyRef}
      data-window-body
      data-keyboard-area={keyboardArea ?? undefined}
      className={cn('ac-window-body flex min-h-0 min-w-0 flex-1', sideways ? 'flex-row' : 'flex-col')}
      onFocus={(e) => {
        const inArea = isInGlobalArea(e.target as Element);
        if (inArea) noteFocusFrom(e.relatedTarget);
        setKeyboardArea(inArea ? 'global' : 'project');
      }}
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (!to || !e.currentTarget.contains(to)) setKeyboardArea(null);
      }}
    >
      {areaFirst ? [area, sash, project] : [project, sash, area]}
    </div>
  );
}
