import { jumpToNextNeedingYou } from './attentionJump';
import { matchJumpShortcut } from './tabShortcuts';
import { useAppChord } from './useAppChord';

/**
 * primary+Shift+J: jump to the next agent tab of the ACTIVE project that needs the user, from
 * any panel. Capture phase on the window, so a focused terminal does not see the chord; never
 * while typing in a text input (a tab rename) or while a modal dialog is open. Key repeat is ignored by the matcher.
 */
export function useAttentionJumpShortcut(): void {
  useAppChord(matchJumpShortcut, () => void jumpToNextNeedingYou());
}
