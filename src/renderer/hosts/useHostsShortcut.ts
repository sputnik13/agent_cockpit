import { useEffect } from 'react';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { isMacPlatform } from '../workspace/tabShortcuts';
import { useHostsStore } from './hostsStore';

interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

/** primary+Shift+H (⇧⌘H on macOS, Ctrl+Shift+H elsewhere). Ignores key repeat. */
export function matchHostsShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'h';
}

export const hostsShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘H' : 'Ctrl+Shift+H');
export const hostsAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+H' : 'Control+Shift+H');

/**
 * primary+Shift+H opens the Hosts dialog from anywhere, a terminal or agent body included (capture phase on the
 * window, so a focused terminal does not see the chord); never while typing in a text input or while another modal
 * dialog is open (the same scope as the inbox chord). The dialog closes with Escape or Done.
 */
export function useHostsShortcut(): void {
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchHostsShortcut(e, isMac)) return;
      // As the inbox chord: not in a text input (a rename), not over another modal dialog.
      if (e.target instanceof HTMLInputElement || isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      // Focus stays where it is until the dialog takes it, so closing the dialog returns it there.
      useHostsStore.getState().setDialogOpen(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
