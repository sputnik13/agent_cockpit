/**
 * A jump to a window that needs the user focuses the waiting request's card, not the composer
 * (docs/design/ui-host-project-model.md "Attention inbox", Actions). The jump says so on its one select
 * (`UnifiedSelectOptions.focusRequest`), so nothing is left armed for a later ordinary selection of the tab.
 */

/** How many frames to wait for a card to render (a project just switched to, a view still loading). */
const CARD_WAIT_FRAMES = 30;

/**
 * Focus the first waiting request card inside `body()`. Until it renders, the composer holds focus; the card takes
 * it when it appears, unless the user moved focus elsewhere meanwhile.
 */
export function focusRequestCard(body: () => Element | null | undefined): void {
  const card = (): HTMLElement | null => body()?.querySelector<HTMLElement>('[data-agent-request]') ?? null;
  const composer = (): HTMLTextAreaElement | null => body()?.querySelector<HTMLTextAreaElement>('textarea') ?? null;
  const now = card();
  if (now) {
    now.focus();
    return;
  }
  const fallback = composer();
  fallback?.focus();
  let frames = 0;
  const step = (): void => {
    const active = document.activeElement;
    // The user went somewhere else: leave their focus alone.
    if (fallback ? active !== fallback : active && active !== document.body) return;
    const found = card();
    if (found) {
      found.focus();
      return;
    }
    if ((frames += 1) < CARD_WAIT_FRAMES) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
