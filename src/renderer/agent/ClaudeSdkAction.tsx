import { useState } from 'react';
import { claudeSdkStateText, type ClaudeSdkState } from '@shared/agent/claudeSdk';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { Button } from '../ui';

/**
 * The Install / Retry action for Anthropic's Claude Agent SDK, beside a Claude start or view that needs it. Main asks
 * in its own dialog (this sends no "confirmed"), downloads into the app's profile and answers the state, which is
 * shown here when the SDK is still not installed. `onInstalled` runs once it is (the launcher reads its availability
 * again; a pane clears its error, a waiting view attaches by itself).
 */
export function ClaudeSdkAction({
  state,
  onInstalled,
  size = 'sm',
}: {
  /** What is known so far (absent: not installed). */
  state?: ClaudeSdkState | null;
  onInstalled?: () => void;
  size?: 'sm' | 'md';
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState<ClaudeSdkState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = now ?? state ?? { status: 'missing' as const };
  const install = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void agentCockpit.agent
      .installClaudeSdk()
      .then((next) => {
        setNow(next);
        if (next.status === 'installed') onInstalled?.();
      })
      .catch((err: unknown) => setError(ipcErrorText(err)))
      .finally(() => setBusy(false));
  };
  const label = busy ? 'Downloading…' : shown.status === 'failed' ? 'Retry download' : 'Install Claude Agent SDK…';
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-claude-sdk={shown.status}>
      {now && now.status !== 'installed' ? (
        <span role="status" className="text-dim" data-claude-sdk-state>
          {claudeSdkStateText(now)}
        </span>
      ) : null}
      {error ? (
        <span role="alert" className="text-removed">
          {error}
        </span>
      ) : null}
      {shown.status === 'installed' ? null : (
        <Button size={size} variant="primary" disabled={busy} onClick={install} data-claude-sdk-install>
          {label}
        </Button>
      )}
    </span>
  );
}
