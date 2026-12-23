import { StateBlock } from '../ui';
import { useSettingsStore } from '../settings/settingsStore';
import { ipcErrorText } from '../providerClient/ipcError';
import { projectProblemsFilter } from '../providerClient/logScope';

/**
 * The terminal backend could not start (docs/design/ui-ux-revamp.md, "Window strip and terminal"): the reason,
 * Retry, Terminal settings (Preferences, where the backend is chosen) and, when main wrote the failure to its log,
 * Show in Logs, which opens the Logs window on this project's errors and warnings. `logged` must be true only for a
 * failure written to the app log: by main (an open main refused, a local control session that ended, a mux that
 * cannot be read while connected) or by the renderer (an open that failed before it reached main).
 * It replaces the terminal body, or covers a terminal whose open failed; it does not change how a terminal is sized.
 */
export function TerminalFailedState({
  reason,
  logged,
  projectId,
  onRetry,
}: {
  reason: string;
  logged: boolean;
  /** The project the failure is about: "Show in Logs" shows its errors and warnings. */
  projectId?: string | null;
  onRetry: () => void;
}): JSX.Element {
  return (
    <StateBlock
      kind="error"
      title="The terminal could not start"
      detail={ipcErrorText(reason)}
      logged={logged}
      logsFilter={projectProblemsFilter(projectId)}
      actions={[
        { label: 'Retry', primary: true, onAction: onRetry },
        { label: 'Terminal settings', onAction: () => useSettingsStore.getState().openAt('terminal') },
      ]}
    />
  );
}
