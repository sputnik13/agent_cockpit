/**
 * The top bar's Attention button and its popover (docs/design/ui-host-project-model.md "Attention inbox";
 * mockup design/mockups/host-project-model/02a-inbox-popover.html). The number is how many windows need the user
 * across all projects (warn tone); an accent dot says a problem or finished item is unseen. Opening the popover marks
 * those seen; it never dismisses them.
 *
 * The popover is a non-modal `role="dialog"` without `data-state="open"`, so the app's chords (the jump, project
 * switches) keep working while it is open (keyboardScope.isModalDialogOpen). Esc or the chord closes it and gives
 * focus back to where it was; a click outside closes it and leaves focus where the click put it; a jump closes it and
 * the target takes focus.
 *
 * While the docked list of the All projects area is on screen (docs/design/ui-global-area.md), the button and the
 * chord move the keyboard into that list instead (and back out when pressed again): no popover opens over a list that
 * is already visible. The button keeps the count either way. The popover's Dock shows the All projects area.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../ui';
import { BellIcon } from '../ui/icons';
import { markInboxSeen, selectHasUnseen, selectNeedCount, useInboxStore } from '../agent/inboxStore';
import { GlobalPanelIds } from '../workspace/panelIds';
import { selectAttentionOnScreen, showGlobalArea, toggleDockedInboxFocus, useGlobalAreaStore } from '../globalArea/globalAreaStore';
import { inboxAriaShortcut, inboxShortcutLabel, isMacPlatform } from '../workspace/tabShortcuts';
import { GLOBAL_AREA_ID } from '../globalArea/areaFocus';
import { InboxList } from './InboxList';
import { useInboxOpenStore } from './inboxOpenStore';

/** The popover's width and its least distance from the window's edges, in px. */
const POPOVER_WIDTH = 520;
const EDGE = 8;

/**
 * Where the popover goes: under the button, right-aligned with it, and moved left or right as needed so it stays
 * inside the window (the button can sit anywhere in a narrow top bar).
 */
export function popoverPlace(button: { right: number; bottom: number }, viewportWidth: number): { top: number; right: number; width: number } {
  const width = Math.max(0, Math.min(POPOVER_WIDTH, viewportWidth - 2 * EDGE));
  const right = Math.max(EDGE, Math.min(viewportWidth - button.right, viewportWidth - width - EDGE));
  return { top: button.bottom + 6, right, width };
}

export function AttentionButton(): JSX.Element {
  const needs = useInboxStore(selectNeedCount(null));
  const unseen = useInboxStore(selectHasUnseen(null));
  const open = useInboxOpenStore((s) => s.open);
  const setOpen = useInboxOpenStore((s) => s.setOpen);
  const docked = useGlobalAreaStore(selectAttentionOnScreen);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const mac = isMacPlatform();
  const [place, setPlace] = useState<{ top: number; right: number; width: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const measure = (): void => {
      const r = wrapRef.current?.getBoundingClientRect();
      if (r) setPlace(popoverPlace(r, window.innerWidth));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const pop = popRef.current;
    (pop?.querySelector<HTMLElement>('[data-inbox-row]') ?? pop)?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent): void => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      setOpen(false, { restoreFocus: false });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, setOpen]);

  // Opening marks problems and finished items seen; those that arrive while it is open are seen too.
  useEffect(() => {
    if (open && unseen) markInboxSeen();
  }, [open, unseen]);

  const name = `Attention${needs > 0 ? `, ${needs} ${needs === 1 ? 'window needs' : 'windows need'} you` : ''}${unseen ? ', unseen items' : ''}`;
  return (
    <div ref={wrapRef} className="relative flex items-center">
      <Button
        size="sm"
        variant={open ? 'primary' : 'default'}
        aria-label={name}
        aria-expanded={docked ? undefined : open}
        aria-haspopup={docked ? undefined : 'dialog'}
        aria-controls={docked ? GLOBAL_AREA_ID : undefined}
        aria-keyshortcuts={inboxAriaShortcut(mac)}
        title={docked ? `Attention: go to the docked list (${inboxShortcutLabel(mac)})` : `Attention (${inboxShortcutLabel(mac)})`}
        data-attention-button
        data-need-count={needs}
        data-attention-docked={docked || undefined}
        // While docked, a press keeps the keyboard where it is, so a second press finds it in the list and gives it back.
        onMouseDown={(e) => {
          if (docked) e.preventDefault();
        }}
        onClick={() => {
          if (open) setOpen(false);
          else if (!toggleDockedInboxFocus()) setOpen(true);
        }}
      >
        <BellIcon />
        {/* Under about 1200px the top bar keeps the icon and the count (the button keeps its name). */}
        <span className="max-[1199px]:hidden">Attention</span>
        {needs > 0 ? (
          <span aria-hidden="true" className="flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-warn px-[4px] text-[10px] font-bold text-bg">
            {needs}
          </span>
        ) : null}
        {unseen ? <span aria-hidden="true" data-attention-unseen className="h-[6px] w-[6px] rounded-full bg-accent" /> : null}
      </Button>
      {open ? (
        <div
          ref={popRef}
          role="dialog"
          aria-label="Attention"
          tabIndex={-1}
          data-attention-popover
          style={place ? { top: place.top, right: place.right, width: place.width } : undefined}
          className="fixed z-50 flex max-h-[min(560px,calc(100vh-64px))] w-[520px] flex-col overflow-hidden rounded-lg border border-edge-strong bg-panel text-fg outline-none elevation-menu"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }}
        >
          <InboxList
            surface="popover"
            onJumped={() => setOpen(false, { restoreFocus: false })}
            onDock={() => {
              // The keyboard goes into the docked list; hiding the area (or the chord again) gives it back to where it
              // was before the popover opened.
              const back = useInboxOpenStore.getState().returnTo;
              setOpen(false, { restoreFocus: false });
              showGlobalArea({ focus: true, panel: GlobalPanelIds.attention, returnTo: back });
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
