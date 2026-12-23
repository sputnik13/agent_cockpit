import { useCallback, useEffect, useState } from 'react';
import type { TmuxSessionInfo } from '@shared/ipc/channels';
import type { MuxSessionInfo } from '@shared/providers/types';
import { agentCockpit } from '../providerClient';
import { isOrphanAgentPane } from '../agent/orphanAgentPanes';
import { Badge, Button, Dialog, IconButton, StateBlock, Tooltip } from '../ui';
import { CloseIcon, StarIcon } from '../ui/icons';

/**
 * Management modal for every tmux session on the agentCockpit socket — including
 * orphans from removed projects. Each can be attached manually (copy the command
 * into your own terminal) or killed; "Kill detached" cleans up everything not
 * currently attached. Opened from the Terminal panel header (mirrors Manage
 * Projects); refreshes its list each time it opens.
 */
export function SessionsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [sessions, setSessions] = useState<TmuxSessionInfo[]>([]);
  const [muxSessions, setMuxSessions] = useState<Array<MuxSessionInfo & { projectId: string }>>([]);
  const [orphans, setOrphans] = useState<Array<MuxSessionInfo & { projectId: string }>>([]);
  /** The orphan pane whose removal waits for its confirmation. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  /** Why the last destroy did not happen (main refused, or the pane is no longer an orphan). */
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [tmux, mux] = await Promise.all([
        agentCockpit.sessions.list(),
        agentCockpit.muxSessions.list(),
      ]);
      setSessions(tmux);
      // An agent pane is not a terminal session: destroying it here would end the pane without stopping its agent
      // session (an agent is closed app-first, from its tab). It is managed from the strip, not listed here, unless
      // it is an orphan (no tab here and not in this profile's report): then only its pane can be removed.
      setMuxSessions(mux.filter((s) => s.kind !== 'agent'));
      setOrphans(mux.filter((s) => s.kind === 'agent' && isOrphanAgentPane(s.projectId, s)));
      setConfirming(null);
    } finally {
      setLoading(false);
    }
  }, []);

  // Refresh whenever the modal opens.
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const copy = async (s: TmuxSessionInfo): Promise<void> => {
    try {
      await navigator.clipboard.writeText(s.attachCommand);
      setCopied(s.name);
      setTimeout(() => setCopied((c) => (c === s.name ? null : c)), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  /** A destroy, then a fresh list; a failure is shown, never swallowed. */
  const destroy = (projectId: string, sessionId: string): void => {
    setError(null);
    void agentCockpit.muxSessions.destroy(projectId, sessionId).then(refresh, (e: unknown) => {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    });
  };

  /** The orphan check is repeated at the click: a report or a tab may have claimed the pane since the list was read. */
  const removeOrphan = (s: MuxSessionInfo & { projectId: string }): void => {
    if (!isOrphanAgentPane(s.projectId, s)) {
      setError('This agent pane now belongs to an agent of this app; close it from its tab.');
      void refresh();
      return;
    }
    destroy(s.projectId, s.sessionId);
  };

  const detached = sessions.filter((s) => !s.attached).length;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Sessions"
      description={`${sessions.length} tmux session(s) · ${muxSessions.length} mux session(s) · ${detached} detached. Killing a session also ends any agent sessions running in its panes.`}
      className="w-[min(92vw,560px)]"
      footer={
        <>
          <Button onClick={() => void refresh()}>
            Refresh
          </Button>
          <Button
            variant="danger"
            disabled={detached === 0}
            onClick={() => void agentCockpit.sessions.killDetached().then(refresh)}
          >
            Kill detached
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
        ) : sessions.length === 0 && muxSessions.length === 0 && orphans.length === 0 ? (
          <StateBlock kind="empty" title="No terminal sessions" detail="Open a terminal to start one." />
        ) : (
          sessions.map((s) => (
            <div
              key={s.name}
              className="flex items-center gap-2 border-b border-edge px-2 py-1.5 last:border-b-0"
            >
              <Badge tone={s.attached ? 'added' : 'neutral'}>
                {s.attached ? 'attached' : 'detached'}
              </Badge>
              <span
                className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg"
                title={s.name}
              >
                {s.name}
              </span>
              <span className="text-[10px] text-dim">{s.windows}w</span>
              <Tooltip content={s.attachCommand}>
                <Button size="sm" onClick={() => void copy(s)}>
                  {copied === s.name ? 'Copied ✓' : 'Copy attach'}
                </Button>
              </Tooltip>
              <IconButton
                label={`Kill ${s.name}`}
                size="sm"
                variant="danger"
                onClick={() => void agentCockpit.sessions.kill(s.name).then(refresh)}
              >
                <CloseIcon />
              </IconButton>
            </div>
          ))
        )}
        {muxSessions.map((s) => (
          <div
            key={`${s.projectId}:${s.sessionId}`}
            className="flex items-center gap-2 border-b border-edge px-2 py-1.5 last:border-b-0"
          >
            <Badge tone={s.exited ? 'neutral' : 'added'}>{s.exited ? 'exited' : 'live'}</Badge>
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
            <IconButton
              label={`${s.pinned ? 'Unpin' : 'Pin'} mux session ${s.sessionId}`}
              size="sm"
              onClick={() =>
                void agentCockpit.muxSessions.pin(s.projectId, s.sessionId, !s.pinned).then(refresh)
              }
            >
              <StarIcon filled={s.pinned} />
            </IconButton>
            <IconButton
              label={`Destroy mux session ${s.sessionId}`}
              size="sm"
              variant="danger"
              onClick={() => destroy(s.projectId, s.sessionId)}
            >
              <CloseIcon />
            </IconButton>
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
