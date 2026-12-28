import { create } from 'zustand';
import { matchGoToShortcut } from '../workspace/tabShortcuts';
import { useAppChord } from '../workspace/useAppChord';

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
  useAppChord(matchGoToShortcut, () => useGoToStore.getState().setOpen(true));
}
