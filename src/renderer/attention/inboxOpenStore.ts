/**
 * Whether the attention inbox's popover is open. Shared by the top-bar button and the ⇧⌘A handler, so the chord and
 * the button toggle one popover. `returnTo` is the element that had focus when the popover opened: closing it (Esc,
 * outside click, the chord again) gives focus back there; a jump does not (the target takes focus).
 */
import { create } from 'zustand';

interface InboxOpenState {
  open: boolean;
  returnTo: HTMLElement | null;
  setOpen(open: boolean, opts?: { restoreFocus?: boolean }): void;
  toggle(): void;
}

function activeElement(): HTMLElement | null {
  const el = typeof document !== 'undefined' ? document.activeElement : null;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

export const useInboxOpenStore = create<InboxOpenState>((set, get) => ({
  open: false,
  returnTo: null,
  setOpen(open, opts) {
    const cur = get();
    if (open === cur.open) return;
    if (open) {
      set({ open: true, returnTo: activeElement() });
      return;
    }
    const back = opts?.restoreFocus === false ? null : cur.returnTo;
    set({ open: false, returnTo: null });
    if (back && back.isConnected) back.focus({ preventScroll: true });
  },
  toggle() {
    get().setOpen(!get().open);
  },
}));

export function resetInboxOpenForTest(): void {
  useInboxOpenStore.setState({ open: false, returnTo: null });
}
