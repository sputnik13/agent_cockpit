import { useEffect } from 'react';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { isMacPlatform, matchGlobalAreaShortcut } from '../workspace/tabShortcuts';
import { toggleGlobalArea } from './globalAreaStore';

/**
 * primary+Shift+G: show the All projects area and move the keyboard into it; pressed again, hide it and give the
 * keyboard back (docs/design/ui-global-area.md "Top bar, toggle and Layout menu"). From anywhere, a terminal or agent
 * body included (capture phase on the window, so a focused terminal does not see the chord); never while typing in a
 * text input or while a modal dialog is open (the same scope as the inbox chord). Key repeat is ignored.
 */
export function useGlobalAreaShortcut(): void {
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchGlobalAreaShortcut(e, isMac)) return;
      if (e.target instanceof HTMLInputElement || isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      toggleGlobalArea({ focus: true });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
