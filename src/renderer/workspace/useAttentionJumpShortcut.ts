import { useEffect } from 'react';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { jumpToNextNeedingYou } from './attentionJump';
import { isMacPlatform, matchJumpShortcut } from './tabShortcuts';

/**
 * primary+Shift+J: jump to the next agent tab of the ACTIVE project that needs the user, from
 * any panel. Capture phase on the window, so a focused terminal does not see the chord; never
 * while typing in a text input (a tab rename) or while a modal dialog is open. Key repeat is ignored by the matcher.
 */
export function useAttentionJumpShortcut(): void {
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchJumpShortcut(e, isMac)) return;
      if (e.target instanceof HTMLInputElement || isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      void jumpToNextNeedingYou();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
