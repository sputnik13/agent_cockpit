import { useCallback, useEffect, useState } from 'react';
import type { MuxSessionInfo } from '@shared/providers/types';
import { agentCockpit } from '../providerClient';
import { isOrphanAgentPane } from '../agent/orphanAgentPanes';
import { Badge, Button, Dialog, IconButton, StateBlock } from '../ui';
import { CloseIcon, StarIcon } from '../ui/icons';
import { ipcErrorText } from '../providerClient/ipcError';
import { useHostsStore } from '../hosts/hostsStore';

/** A listed session: on a host other than its project's own folder's it names that host and its terminal scope. */
type SessionRow = MuxSessionInfo & { projectId: string; hostId?: string; scopeId?: string };

/** What a row's destroy and pin are addressed by: its terminal scope (the project id on the project folder's host). */
const addressOf = (s: SessionRow): string => s.scopeId ?? s.projectId;
/** A row's list key: never the scope id itself (it holds a NUL). */
const rowKey = (s: SessionRow): string => `${s.projectId}:${s.hostId ?? ''}:${s.sessionId}`;

/** A host's name for a row that is not on its project's own folder's host. */
const useRowHostName = (hostId: string): string =>
  useHostsStore((st) => st.hosts.find((h) => h.hostId === hostId)?.name ?? 'a host');

/** The host of a session that is not on its project's own folder's host, by name. */
function RowHost({ hostId }: { hostId: string }): JSX.Element {
  const name = useRowHostName(hostId);
  return <Badge tone="neutral" data-session-host={hostId}>{`on ${name}`}</Badge>;
}

/**
 * A row's Pin and Destroy. Session ids repeat on another host's daemon, so a row on another host says its host in
 * the control's name, and both act on the row's own address.
 */
function RowActions({ row, onPin, onDestroy }: { row: SessionRow; onPin: () => void; onDestroy: () => void }): JSX.Element {
  const hostName = useRowHostName(row.hostId ?? '');
  const where = row.hostId ? ` on ${hostName}` : '';
  return (
    <>
      <IconButton label={`${row.pinned ? 'Unpin' : 'Pin'} mux session ${row.sessionId}${where}`} size="sm" onClick={onPin}>
        <StarIcon filled={row.pinned} />
      </IconButton>
      <IconButton label={`Destroy mux session ${row.sessionId}${where}`} size="sm" variant="danger" onClick={onDestroy}>
        <CloseIcon />
      </IconButton>
    </>
  );
}

/**
 * Management modal for the Cockpit mux sessions of EVERY presence (each open project's sessions on its own folder's
 * host and on every other host it is attached to), and for the agent panes no session of this app runs in
 * (orphans). A mux session can be pinned or destroyed; an orphan agent pane can only be removed. Opened from
 * the Terminal panel header (mirrors Manage Projects); refreshes its list each time it opens.
 */
export function SessionsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [muxSessions, setMuxSessions] = useState<SessionRow[]>([]);
  const [orphans, setOrphans] = useState<SessionRow[]>([]);
  /** The orphan pane whose removal waits for its confirmation. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** Why the last destroy did not happen (main refused, or the pane is no longer an orphan). */
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const mux: SessionRow[] = await agentCockpit.muxSessions.list();
      // An agent pane is not a terminal session: destroying it here would end the pane without stopping its agent
      // session (an agent is closed app-first, from its tab). It is managed from the strip, not listed here, unless
      // it is an orphan (no tab here and not in this profile's report): then only its pane can be removed.
      setMuxSessions(mux.filter((s) => s.kind !== 'agent'));
      // Only on the project folder's host: the report an orphan is judged against is that host's, and pane ids
      // repeat on another host's daemon.
      setOrphans(mux.filter((s) => s.kind === 'agent' && !s.scopeId && isOrphanAgentPane(s.projectId, s)));
      setConfirming(null);
    } finally {
      setLoading(false);
    }
  }, []);

  // Refresh whenever the modal opens.
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  /** A destroy, then a fresh list; a failure is shown, never swallowed. */
  const destroy = (address: string, sessionId: string): void => {
    setError(null);
    void agentCockpit.muxSessions.destroy(address, sessionId).then(refresh, (e: unknown) => {
      setError(ipcErrorText(e));
      void refresh();
    });
  };

  /** The orphan check is repeated at the click: a report or a tab may have claimed the pane since the list was read. */
  const removeOrphan = (s: SessionRow): void => {
    if (!isOrphanAgentPane(s.projectId, s)) {
      setError('This agent pane now belongs to an agent of this app; close it from its tab.');
      void refresh();
      return;
    }
    destroy(s.projectId, s.sessionId);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Sessions"
      description={`${muxSessions.length} mux session(s). Destroying a session also ends any agent sessions running in its panes.`}
      className="w-[min(92vw,560px)]"
      footer={
        <>
          <Button onClick={() => void refresh()}>
            Refresh
          </Button>
          <Button onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </>
      }
    >
      {error ? (
        <div role="alert" className="mb-2 text-xs text-removed">
          {error}
        </div>
      ) : null}
      <div className="max-h-[50vh] overflow-auto rounded border border-edge">
        {loading ? (
          <StateBlock kind="loading" title="Reading sessions…" />
        ) : muxSessions.length === 0 && orphans.length === 0 ? (
          <StateBlock kind="empty" title="No terminal sessions" detail="Open a terminal to start one." />
        ) : null}
        {muxSessions.map((s) => (
          <div
            key={rowKey(s)}
            className="flex items-center gap-2 border-b border-edge px-2 py-1.5 last:border-b-0"
          >
            <Badge tone={s.exited ? 'neutral' : 'added'}>{s.exited ? 'exited' : 'live'}</Badge>
            {s.hostId ? <RowHost hostId={s.hostId} /> : null}
            {s.attachedKind === 'tty' && <Badge tone="neutral">attached from terminal</Badge>}
            {s.recoveryDiagnostic && (
              <Badge tone="warn" title={s.recoveryDiagnostic}>
                cold restart required
              </Badge>
            )}
            {s.broadcast && <Badge tone="neutral">broadcast</Badge>}
            {s.broadcast && <Badge tone="neutral">{s.broadcastScope}</Badge>}
            {s.pinned && <Badge tone="neutral">pinned</Badge>}
            <span
              className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg"
              title={s.sessionId}
            >
              {s.key || s.sessionId}
            </span>
            <span className="text-[10px] text-dim" title={s.windowId}>
              {s.projectId.slice(0, 8)} · {s.windowId}
            </span>
            <RowActions
              row={s}
              onPin={() => void agentCockpit.muxSessions.pin(addressOf(s), s.sessionId, !s.pinned).then(refresh)}
              onDestroy={() => destroy(addressOf(s), s.sessionId)}
            />
          </div>
        ))}
        {orphans.map((s) => {
          const id = `${s.projectId}:${s.sessionId}`;
          return (
            <div key={id} className="flex flex-col gap-1 border-b border-edge px-2 py-1.5 last:border-b-0">
              <div className="flex items-center gap-2">
                <Badge tone="warn">agent pane, no session here</Badge>
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg" title={s.sessionId}>
                  {s.key}
                </span>
                <span className="text-[10px] text-dim" title={s.windowId}>
                  {s.projectId.slice(0, 8)} · {s.windowId}
                </span>
                {confirming === id ? null : (
                  <Button size="sm" variant="danger" onClick={() => setConfirming(id)}>
                    Remove pane…
                  </Button>
                )}
              </div>
              {confirming === id ? (
                <div className="flex items-center gap-2 text-xs text-dim" role="alert">
                  <span className="min-w-0 flex-1">
                    Removes only this pane from the window. No agent session of this app runs in it (it came from
                    another or an older app profile, or its agent was closed here): nothing is stopped; no session or
                    host is touched.
                  </span>
                  <Button size="sm" onClick={() => setConfirming(null)}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => removeOrphan(s)}
                  >
                    Remove pane
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Dialog>
  );
}
