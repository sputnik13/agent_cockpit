/**
 * The pane actions of the terminal on screen, shown at the right end of the unified tab strip
 * (docs/design/ui-ux-revamp.md, "Window strip and terminal", package 14).
 *
 * `TerminalWorkspace` owns one detached element and hands it to the strip (which places it, inline or
 * behind its "Pane actions" button) and, through this context, to the terminal backend below it. The
 * backend portals its own actions (same components, same handlers) into it, so the separate pane
 * toolbar row is gone. Outside the workspace there is no slot and a backend keeps its own header row.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const StripActionsSlotContext = createContext<HTMLElement | null>(null);

export const StripActionsSlotProvider = StripActionsSlotContext.Provider;

export function useStripActionsSlot(): HTMLElement | null {
  return useContext(StripActionsSlotContext);
}

/**
 * Renders a backend's pane actions into the strip. The group keeps `data-terminal-shortcut-scope`: the
 * actions were inside the terminal's shortcut scope when they were a toolbar over it, and the terminal
 * chords (split, tab cycling) still work while one of them has focus.
 */
export function StripPaneActions({ slot, children }: { slot: HTMLElement; children: ReactNode }): JSX.Element {
  return createPortal(
    <div role="group" aria-label="Pane actions" data-terminal-shortcut-scope className="flex items-center gap-[4px]">
      {children}
    </div>,
    slot,
  );
}
