import { useEffect, useRef } from 'react';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { isMacPlatform } from './tabShortcuts';
import { composerClaims } from '../agent/composerKeys/composerClaims';

/**
 * One app-wide chord: `match` says which key event it is, `run` does it. Registered on the window in the capture phase,
 * so a focused terminal or agent body does not see the chord; it never fires for an event another handler already
 * handled (`defaultPrevented`), during IME composition, while typing in a text input (a tab rename), or while a modal
 * dialog is open. A matched chord is consumed (`preventDefault` and `stopPropagation`). Key repeat is the matcher's
 * business.
 *
 * `scope` loosens the two exclusions for a chord that must work from anywhere: `inInput: true` also fires while a text
 * input has the keyboard (Preferences, Logs), `behindModal: true` also fires while a modal dialog is open (Logs).
 * Both default to false.
 */
export interface AppChordScope {
  inInput?: boolean;
  behindModal?: boolean;
}

export function useAppChord(
  match: (e: KeyboardEvent, isMac: boolean) => boolean,
  run: () => void,
  scope: AppChordScope = {},
): void {
  const matchRef = useRef(match);
  const runRef = useRef(run);
  const scopeRef = useRef(scope);
  matchRef.current = match;
  runRef.current = run;
  scopeRef.current = scope;
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchRef.current(e, isMac)) return;
      // The agent message box's own keys stand first (composerKeys/composerClaims.ts).
      if (composerClaims(e)) return;
      const { inInput = false, behindModal = false } = scopeRef.current;
      if (!inInput && e.target instanceof HTMLInputElement) return;
      if (!behindModal && isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      runRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
