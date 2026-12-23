/**
 * "Ask an agent" for a terminal view (docs/design/unified-tabs.md "Hand-offs"): the entry
 * points shared by every terminal surface, so the control-mode pane and the session-per-tab / mux
 * terminal behave the same.
 *
 * - A right-click on a terminal that HAS a selection opens a one-item menu at the pointer. With no selection
 *   nothing is intercepted, so a program that uses the right button (mouse reporting) is untouched.
 *   "Has a selection" means BEFORE the click: xterm (on macOS, `rightClickSelectsWord` defaults on) selects
 *   the word under a right-click in its own `contextmenu` handler, so the selection is read in a capture
 *   listener on the host, which runs before xterm's, and a word xterm selected for the click never counts.
 *   xterm's option is left alone (its word selection is the platform's own right-click behavior).
 * - primary+Shift+K does the same from the keyboard, again only while the terminal has a selection, so the
 *   chord reaches the program otherwise. It is handled in the capture phase on the terminal's host, before
 *   the terminal's own key handling.
 *
 * Both only call {@link requestAskAgent}; the chooser itself lives in the workspace.
 */
import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { PointMenu } from '../ui';
import { handoffHost, requestAskAgent } from './handoff';
import { askAgentShortcutLabel, isMacPlatform, matchAskAgentShortcut } from './tabShortcuts';

export function useAskAgentAffordance({
  projectId,
  hostRef,
  getSelection,
  focusTerminal,
}: {
  projectId: string;
  hostRef: RefObject<HTMLElement | null>;
  /** The terminal's current selection ('' when none), read at the moment of the event. */
  getSelection: () => string;
  focusTerminal: () => void;
}): { onContextMenu: (e: MouseEvent) => void; menu: JSX.Element | null } {
  const [at, setAt] = useState<{ x: number; y: number; text: string } | null>(null);
  const chosen = useRef(false);
  const read = useRef(getSelection);
  read.current = getSelection;
  // The selection as it was when the right button went down, before xterm's own handler could change it.
  const beforeClick = useRef<string | null>(null);
  const focus = useRef(focusTerminal);
  focus.current = focusTerminal;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || !matchAskAgentShortcut(e, isMac)) return;
      const text = read.current();
      if (text.trim() === '' || !handoffHost(projectId)) return;
      e.preventDefault();
      e.stopPropagation();
      requestAskAgent(projectId, text);
    };
    const onContext = (): void => {
      beforeClick.current = read.current();
    };
    host.addEventListener('keydown', onKey, true);
    host.addEventListener('contextmenu', onContext, true);
    return () => {
      host.removeEventListener('keydown', onKey, true);
      host.removeEventListener('contextmenu', onContext, true);
    };
  }, [hostRef, projectId]);

  const onContextMenu = (e: MouseEvent): void => {
    // The pre-click selection when the capture listener saw this click; the live one only without it.
    const text = beforeClick.current ?? read.current();
    beforeClick.current = null;
    if (text.trim() === '' || !handoffHost(projectId)) return;
    e.preventDefault();
    chosen.current = false;
    setAt({ x: e.clientX, y: e.clientY, text });
  };

  const menu = at ? (
    <PointMenu
      open
      x={at.x}
      y={at.y}
      label="Terminal selection"
      items={[
        {
          label: 'Ask an agent…',
          shortcut: askAgentShortcutLabel(isMacPlatform()),
          onSelect: () => {
            chosen.current = true;
            requestAskAgent(projectId, at.text);
          },
        },
      ]}
      onOpenChange={(open) => {
        if (!open) setAt(null);
      }}
      onClosed={() => {
        // Dismissed (Escape, a click elsewhere): back to the terminal. After a choice the chooser owns focus.
        if (!chosen.current) focus.current();
      }}
    />
  ) : null;

  return { onContextMenu, menu };
}
