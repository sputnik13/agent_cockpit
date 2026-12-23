import { useEffect, useRef } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { Button } from '../ui';
import { ConsentDisclosure } from './ConsentDisclosure';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import { cancelPending, resolvePending, startPending } from './pendingAgent';
import type { HarnessTab } from './harnessStore';

/**
 * Body of an agent tab that has no session host yet. While `asking` it holds the
 * "Start this session?" disclosure; nothing is started before Start. Cancel closes the tab.
 */
export function PendingAgentBody({
  projectId,
  tab,
  active,
}: {
  projectId: string;
  tab: HarnessTab;
  active: boolean;
}): JSX.Element | null {
  const pending = tab.pending;
  const startRef = useRef<HTMLButtonElement | null>(null);
  const phase = pending?.phase;
  useEffect(() => {
    if (active && phase === 'asking' && mayTakeFocusAutomatically()) startRef.current?.focus();
  }, [active, phase]);
  if (!pending || !tab.harness) return null;
  const label = HARNESS_LABELS[tab.harness];
  if (pending.phase === 'checking' || pending.phase === 'starting') {
    return (
      <div className="agent-font flex h-full items-center justify-center p-4 text-[length:calc(var(--mono-size)*1.08)] text-dim" role="status">
        {pending.phase === 'checking' ? `Opening ${label}…` : `Starting ${label}…`}
      </div>
    );
  }
  return (
    <div className="agent-font flex h-full items-center justify-center overflow-auto p-4" data-pending-agent={pending.phase}>
      <div className="flex max-w-xl flex-col gap-3">
        <h2 className="text-[length:calc(var(--mono-size)*1.08)] text-fg">
          {pending.phase === 'error' ? `${label} could not start` : 'Start this session?'}
        </h2>
        <div className="text-[length:calc(var(--mono-size)*0.92)] text-dim">
          Directory <span className="break-all font-mono text-fg" data-pending-agent-dir>{pending.cwd}</span>
        </div>
        {pending.phase === 'asking' ? <ConsentDisclosure harness={tab.harness} /> : null}
        {pending.phase === 'error' ? (
          <div role="alert" className="text-[length:calc(var(--mono-size)*0.92)] text-removed">
            {pending.error}
          </div>
        ) : null}
        <div className="flex gap-2">
          {/* After an error the record is asked again, so a retry never approves a directory unseen. */}
          <Button
            ref={startRef}
            variant="primary"
            onClick={() =>
              void (pending.phase === 'error'
                ? resolvePending(projectId, tab.agentId)
                : startPending(projectId, tab.agentId))
            }
          >
            {pending.phase === 'error' ? 'Try again' : 'Start'}
          </Button>
          <Button variant="default" onClick={() => cancelPending(projectId, tab.agentId)}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}
