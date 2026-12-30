/**
 * The slim bar over a terminal tab that runs a harness session (the TUI view of the two views): it says which
 * session the tab holds and offers the switch back to the native view, and Resume when the mux recovered the
 * window after a restart. The tab itself is an ordinary terminal tab.
 */
import { HARNESS_LABELS } from '@shared/agent/types';
import { harnessSwitchesViews } from '@shared/agent/terminalCommand';
import { Button } from '../ui';
import type { HarnessTabLink } from './harnessTabsStore';

export function HarnessTerminalBar({
  link,
  busy,
  onSwitchToNative,
  onResume,
}: {
  link: HarnessTabLink;
  busy: boolean;
  /** Absent off this computer as the project folder's host: the switch back was built for it alone. */
  onSwitchToNative?: () => void;
  /** Present only when the window's process is gone and the daemon can start it again. */
  onResume?: () => void;
}): JSX.Element {
  return (
    <div
      role="group"
      aria-label={`${HARNESS_LABELS[link.harness]} session in this terminal tab`}
      className="flex shrink-0 items-center gap-2 border-b border-edge bg-panel px-2.5 py-1 text-xs"
      data-harness-terminal-bar
    >
      <span className="min-w-0 flex-1 truncate text-dim">
        <span className="font-medium text-fg">{HARNESS_LABELS[link.harness]}</span> session in the terminal
        {onResume ? ' ended' : ''}
      </span>
      {onResume ? (
        <Button size="sm" disabled={busy} onClick={onResume} title="Start this session again in this terminal">
          Resume
        </Button>
      ) : null}
      {/* A grok conversation stays in the view it was opened in (no switch between its two views). */}
      {!harnessSwitchesViews(link.harness) || !onSwitchToNative ? null : (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !link.sessionId}
          title={
            link.sessionId
              ? 'End the terminal and continue this session in the native view'
              : 'This window did not record its session id'
          }
          onClick={onSwitchToNative}
        >
          {busy ? 'Switching…' : 'Native view'}
        </Button>
      )}
    </div>
  );
}
