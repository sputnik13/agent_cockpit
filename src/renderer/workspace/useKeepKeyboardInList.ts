import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react';

/**
 * Keeps the keyboard in a row list when the row (or a control in it) that has it leaves the list: it goes to the
 * list's own root rather than falling to the page. Spread the returned handlers on the root, which must be focusable
 * (`tabIndex={-1}`); pass `enabled: false` for a surface that does not keep the keyboard (the popover).
 *
 * Only when the focused element went with an update and focus fell to the page: if the user left the list (a blur to
 * another element, or to the page while the element still exists), a later removal must not take the keyboard back.
 * The check runs after every render, which is cheap and covers whatever update removed the row.
 */
export function useKeepKeyboardInList(
  rootRef: RefObject<HTMLElement>,
  enabled = true,
): { onFocus: (e: FocusEvent<HTMLElement>) => void; onBlur: (e: FocusEvent<HTMLElement>) => void } {
  /** The element in the list that has the keyboard (null once it moved elsewhere). */
  const focusedRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const was = focusedRef.current;
    if (!enabled || !root || !was || was.isConnected) return;
    focusedRef.current = null;
    if (!document.activeElement || document.activeElement === document.body) root.focus({ preventScroll: true });
  });
  return {
    onFocus: (e) => {
      focusedRef.current = e.target as HTMLElement;
    },
    onBlur: (e) => {
      const to = e.relatedTarget as Node | null;
      if (to) {
        if (!e.currentTarget.contains(to)) focusedRef.current = null;
        return;
      }
      // To the page: a click on nothing focusable, or the element being removed. After this task, a removal has
      // been handled (the layout effect); an element still there means the user left the list.
      const was = focusedRef.current;
      queueMicrotask(() => {
        if (was?.isConnected && focusedRef.current === was) focusedRef.current = null;
      });
    },
  };
}
