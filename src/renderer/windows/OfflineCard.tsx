/**
 * The body of a tab whose presence is not connected (docs/design/ui-host-project-model.md "Host down (partial
 * state)"): "<host> is offline", that the session keeps running on the host and reattaches, the reason and since
 * when, the project's other windows waiting on the same host, and Reconnect, Open Hosts and Show in Logs. While the
 * presence connects it says "Connecting to <host>…" with no failure line. A labelled group: its reason is text,
 * never a tooltip.
 *
 * ONE card for every presence: a tab on the host of the project's own folder and a tab on any other host show this
 * same card with the same Reconnect (the caller's `onReconnect`, `windows:create` with `connectOnly`). It reads only
 * the status of the presence it is given by key (`scopeId`, the presence store) and the host list; it never reads
 * the active project, never shows the window's last screen (that would be old data) and never blocks the strip.
 */
import { useId, useState } from 'react';
import type { ConnectionStatus } from '@shared/providers/types';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import { Button, Spinner, openLogs, SHOW_IN_LOGS } from '../ui';
import { hostProblemsFilter } from '../providerClient/logScope';
import { usePresenceStore } from '../providerClient';
import { useHostsStore } from '../hosts/hostsStore';
import { ipcErrorText } from '../providerClient/ipcError';

export interface OfflineCardProps {
  hostId: string;
  /** The presence's key in the presence store (its status is read by it): the tab's terminal scope id. */
  scopeId: string;
  /** A tab that waits for this host: what opens once it is connected (said in place of the reattach sentence). */
  waitingFor?: string;
  /** The project's other windows on the same host, by label. */
  others: readonly string[];
  /** Connect the presence again; resolves to a sentence when it was refused, null when it was accepted. */
  onReconnect: () => Promise<string | null>;
}

const isConnecting = (status: ConnectionStatus | null): boolean =>
  status?.state === 'connecting' || status?.state === 'reconnecting';

function sinceText(since: string | undefined): string | null {
  if (!since) return null;
  const at = Date.parse(since);
  if (Number.isNaN(at)) return null;
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function OfflineCard({ hostId, scopeId, others, onReconnect, waitingFor }: OfflineCardProps): JSX.Element {
  const titleId = useId();
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId));
  const name = host?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'The host');
  const status = usePresenceStore((s) => s.statuses[scopeId] ?? null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const connecting = busy || isConnecting(status);
  const reason = status?.detail ?? host?.detail ?? null;
  const since = sinceText(status?.since);

  const reconnect = (): void => {
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    void onReconnect()
      .then((message) => setRefusal(message))
      .catch((e: unknown) => setRefusal(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-offline-card={hostId}
      className="flex h-full min-h-0 w-full flex-col overflow-auto bg-bg p-[16px]"
    >
      <div className="m-auto flex max-w-[440px] flex-col items-center gap-[8px] text-center text-[12px] text-dim">
        {connecting ? <Spinner /> : null}
        <p id={titleId} className="text-[13px] font-semibold text-fg-strong">
          {connecting
            ? `Connecting to ${name}…`
            : hostId === LOCAL_HOST_ID
              ? 'This project is not connected on this computer'
              : `${name} is offline`}
        </p>
        {waitingFor ? (
          <p data-offline-waiting>{waitingFor}</p>
        ) : (
          <p>The session keeps running on {name} and this window reattaches when the host is back.</p>
        )}
        {!connecting && (reason || since) ? (
          <p data-offline-reason>
            {reason ?? 'Not connected'}
            {since ? ` (since ${since})` : ''}
          </p>
        ) : null}
        {others.length > 0 ? (
          <p data-offline-others>
            Also waiting on {name}: {others.join(', ')}
          </p>
        ) : null}
        {refusal ? (
          <p role="alert" className="text-removed">
            {refusal}
          </p>
        ) : null}
        <div className="mt-[4px] flex flex-wrap justify-center gap-[8px]">
          <Button variant="primary" disabled={connecting} onClick={reconnect}>
            Reconnect
          </Button>
          <Button onClick={() => useHostsStore.getState().setDialogOpen(true)}>Open Hosts</Button>
          <Button onClick={() => openLogs(hostProblemsFilter(hostId, name))}>{SHOW_IN_LOGS}</Button>
        </div>
      </div>
    </div>
  );
}
