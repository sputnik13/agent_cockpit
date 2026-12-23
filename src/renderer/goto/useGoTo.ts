import { useEffect } from 'react';
import { create } from 'zustand';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { isMacPlatform, matchGoToShortcut } from '../workspace/tabShortcuts';

interface GoToState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

/** Whether Go to (⇧⌘P) shows. */
export const useGoToStore = create<GoToState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

/**
 * primary+Shift+P: open Go to from anywhere, a terminal or agent body included (capture phase on the window, so a
 * focused terminal does not see the chord); never while typing in a text input (a tab rename) or while another modal
 * dialog is open (Go to is a modal dialog itself, so the chord does nothing while it shows; Escape closes it). Key
 * repeat is ignored.
 */
export function useGoToShortcut(): void {
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchGoToShortcut(e, isMac)) return;
      if (e.target instanceof HTMLInputElement || isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      useGoToStore.getState().setOpen(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
