/**
 * True while a tab-strip rename input holds keyboard focus. Programmatic terminal focus
 * (a delayed select/mux-reply/active-pane focus move) must not take focus from it: the input
 * commits and closes on blur, so a late focus move would end the user's rename mid-edit.
 * Shared by every renderer's `focus()` and the tab-body focus seam.
 */
export function isTabRenameFocused(): boolean {
  const ae = document.activeElement;
  return ae instanceof HTMLInputElement && ae.closest('[data-strip-scroller]') !== null;
}
