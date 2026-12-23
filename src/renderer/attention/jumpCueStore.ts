/**
 * The status bar's line after a jump to another window ("Went to <window> in <project>"): the inbox's jump and the
 * jump chord when it crosses projects say where they went (docs/design/ui-host-project-model.md "Flow"). The status
 * bar shows it in its own polite status region and clears it after {@link JUMP_CUE_MS}.
 */
import { create } from 'zustand';

export const JUMP_CUE_MS = 8000;

interface JumpCueState {
  text: string | null;
  /** Rises with every announcement, so the same text said twice is announced twice. */
  seq: number;
  announce: (text: string) => void;
  clear: () => void;
}

export const useJumpCueStore = create<JumpCueState>((set) => ({
  text: null,
  seq: 0,
  announce: (text) => set((s) => ({ text, seq: s.seq + 1 })),
  clear: () => set({ text: null }),
}));
