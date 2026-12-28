import { matchInboxShortcut } from '../workspace/tabShortcuts';
import { useAppChord } from '../workspace/useAppChord';
import { toggleDockedInboxFocus } from '../globalArea/globalAreaStore';
import { useInboxOpenStore } from './inboxOpenStore';

/**
 * primary+Shift+A: open or close the attention inbox from anywhere, a terminal or agent body included. Capture phase
 * on the window, so a focused terminal does not see the chord; never while typing in a text input (a tab rename) or
 * while a modal dialog is open. The inbox popover is not modal, so the chord closes it again. Key repeat is ignored.
 * While the All projects area shows the docked list, the chord moves the keyboard into it (and back out) instead.
 */
export function useInboxShortcut(): void {
  useAppChord(matchInboxShortcut, () => {
    const inbox = useInboxOpenStore.getState();
    if (inbox.open) inbox.setOpen(false);
    else if (!toggleDockedInboxFocus()) inbox.setOpen(true);
  });
}
