/**
 * One header row per panel group (docs/design/ui-ux-revamp.md, "Panel groups", package 6).
 *
 * A panel's actions are rendered by the panel itself (same components, same handlers, same React
 * context) but shown in its Dockview group header: the panel host gives every panel a header slot
 * (a detached element) through {@link PanelHeaderSlotProvider}; {@link PanelHeaderActions} portals
 * into it, and the group header shows the slot of its active panel. Outside a host (tests,
 * standalone mounts) there is no slot and the actions render inline as a header row of their own.
 *
 * {@link MovableActions} is the collapse rule: it shows a node of live controls inline, or, when the
 * owner says they do not fit, behind a "More actions" button that opens a popover holding the same
 * node. The node is moved, never re-rendered, so its controls keep their state and handlers.
 *
 * The context lives in `ui/` so the dependency points inward (workspace provides, ui never imports
 * workspace).
 */
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { IconButton } from './Button';
import { MoreIcon } from './icons';

const PanelHeaderSlotContext = createContext<HTMLElement | null>(null);

/** Provided by the panel host: the element its group header shows while the panel is active. */
export const PanelHeaderSlotProvider = PanelHeaderSlotContext.Provider;

/** The current panel's header slot, or `null` outside a panel host. */
export function usePanelHeaderSlot(): HTMLElement | null {
  return useContext(PanelHeaderSlotContext);
}

const HeaderActionsShownContext = createContext(true);

/**
 * Says whether the subtree's {@link PanelHeaderActions} are the ones the header shows. A panel that keeps
 * several bodies mounted (Content keeps a viewer per visited file tab) wraps each body, so only the shown
 * body's actions reach the one slot.
 */
export const HeaderActionsShownProvider = HeaderActionsShownContext.Provider;

/** Marks a slot whose actions take the whole header row (the terminal's tab strip). */
export const HEADER_FILL_ATTR = 'data-header-fill';

export interface PanelHeaderActionsProps {
  /** Accessible name of the group of actions ("Changes actions"). */
  label: string;
  /** The actions take the header's free width (a tab strip), instead of sitting at its right end. */
  fill?: boolean;
  children: ReactNode;
}

/**
 * A panel's header actions. In a panel host they render in the group header (the name-repeating inner
 * header row is gone); outside one they are a 32px row of their own, as before.
 */
export function PanelHeaderActions({ label, fill = false, children }: PanelHeaderActionsProps): JSX.Element | null {
  const slot = usePanelHeaderSlot();
  const shown = useContext(HeaderActionsShownContext);
  const group = (
    <div
      role="group"
      aria-label={label}
      {...(fill ? { [HEADER_FILL_ATTR]: '' } : {})}
      className={cn('flex h-full min-w-0 items-center gap-[4px]', fill && 'flex-1')}
    >
      {children}
    </div>
  );
  if (slot) return shown ? createPortal(group, slot) : null;
  return (
    <div className="flex h-8 shrink-0 items-center justify-end gap-[4px] border-b border-edge bg-panel px-[8px] text-[13px]">
      {group}
    </div>
  );
}

/** Popper content from the menus inside a popover (Radix portals it to the body): a click there is not "outside". */
const POPPER = '[data-radix-popper-content-wrapper]';

export interface MovableActionsProps {
  /** The element holding the live controls. Appended here; never re-created. */
  node: HTMLElement | null;
  /** Show the controls behind a "More actions" button instead of inline. */
  collapsed: boolean;
  /** Accessible name of the popover and the button that opens it. */
  label: string;
  className?: string;
}

/**
 * Shows `node` inline, or behind a button that opens a popover with it when `collapsed`. The popover is a
 * non-modal dialog, keyboard operable: it opens on Enter or Space, focus moves to its first control,
 * Escape closes it and returns focus to the button, and a click or focus outside it (not in a menu it
 * opened) closes it.
 *
 * The node is shared between instances: a panel moved to another Dockview group is shown by that group's
 * instance while the old group's instance lets go of it, in one commit and in either order. So an instance
 * only ever detaches the node from a host it appended it to itself; once another instance has taken the
 * node, this one leaves it alone.
 */
export function MovableActions({ node, collapsed, label, className }: MovableActionsProps): JSX.Element {
  const inlineRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number }>({ top: 0, right: 0 });
  const popId = useId();

  useEffect(() => {
    if (!collapsed) setOpen(false);
  }, [collapsed]);

  // Put the node where it shows now. A layout effect, so it never paints in the wrong place.
  // The cleanup lets go of the node only from the host this run put it in, and only if it is still there:
  // React runs every layout cleanup of a commit before any layout setup, so a group that takes the node in
  // the same commit always appends last, and a later cleanup finds the node elsewhere and leaves it.
  useLayoutEffect(() => {
    if (!node) return undefined;
    const host = collapsed ? (open ? popRef.current : null) : inlineRef.current;
    if (!host) return undefined;
    if (node.parentElement !== host) host.appendChild(node);
    return () => {
      if (node.parentElement === host) node.remove();
    };
  }, [node, collapsed, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const b = buttonRef.current?.getBoundingClientRect();
    if (b) setPlace({ top: b.bottom + 4, right: Math.max(8, window.innerWidth - b.right) });
    const first = popRef.current?.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select, [tabindex]:not([tabindex="-1"])',
    );
    first?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const pop = popRef.current;
    const close = (refocus: boolean): void => {
      setOpen(false);
      if (refocus) buttonRef.current?.focus();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close(true);
    };
    const onDown = (e: PointerEvent): void => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (pop?.contains(t) || buttonRef.current?.contains(t) || t.closest(POPPER)) return;
      close(false);
    };
    // Focus leaving the popover (Tab past its last control, Shift+Tab before its first) closes it.
    const onFocusOut = (e: FocusEvent): void => {
      const to = e.relatedTarget;
      if (!(to instanceof Element)) return;
      if (pop?.contains(to) || buttonRef.current?.contains(to) || to.closest(POPPER)) return;
      close(false);
    };
    pop?.addEventListener('keydown', onKey);
    pop?.addEventListener('focusout', onFocusOut);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      pop?.removeEventListener('keydown', onKey);
      pop?.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [open]);

  if (!collapsed) {
    return <div ref={inlineRef} data-actions-inline className={cn('flex min-w-0 items-center', className)} />;
  }
  return (
    <>
      <IconButton
        ref={buttonRef}
        size="sm"
        label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        data-actions-more
        onClick={() => setOpen((o) => !o)}
      >
        <MoreIcon />
      </IconButton>
      {open
        ? createPortal(
            <div
              ref={popRef}
              id={popId}
              role="dialog"
              aria-label={label}
              data-actions-popover
              style={{ top: place.top, right: place.right }}
              className="fixed z-50 flex max-w-[calc(100vw-16px)] flex-wrap items-center gap-[4px] rounded-lg border border-edge-strong bg-panel p-[4px] elevation-menu [&>*]:flex-wrap"
            />,
            document.body,
          )
        : null}
    </>
  );
}
