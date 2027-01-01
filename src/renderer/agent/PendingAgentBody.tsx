import { useEffect, useRef } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { namedProfileAccountReady, supportsNamedLaunchProfile } from '@shared/agent/launchProfiles';
import { claudeSdkStateOf, isClaudeSdkRequired, withoutSdkCode } from '@shared/agent/claudeSdk';
import { ClaudeSdkAction } from './ClaudeSdkAction';
import { LaunchProfileSignIn } from './LaunchProfileSignIn';
import { Button } from '../ui';
import { useHostsStore } from '../hosts/hostsStore';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import { ConsentDisclosure } from './ConsentDisclosure';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import { cancelPending, resolvePending, startPending } from './pendingAgent';
import type { HarnessTab } from './harnessStore';

/**
 * Body of an agent tab that has no session host yet. While `asking` it holds the
 * "Start this session?" disclosure; nothing is started before Start. Cancel closes the tab. A tab that waits for
 * its host asks nothing; one whose folder is missing on its host, or whose start failed, says why (`error`). A tab
 * for the harness's terminal UI (`pending.view === 'terminal'`) says so, and its Start opens that terminal.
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
  const profileHost = pending?.launchProfile?.hostId;
  const hostName = useHostsStore((s) => s.hosts.find(({ hostId }) => hostId === profileHost)?.name)
    ?? (profileHost === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'the project host');
  const startRef = useRef<HTMLButtonElement | null>(null);
  const phase = pending?.phase;
  useEffect(() => {
    if (active && phase === 'asking' && mayTakeFocusAutomatically()) startRef.current?.focus();
  }, [active, phase]);
  if (!pending || !tab.harness) return null;
  const label = HARNESS_LABELS[tab.harness];
  // "Open in terminal" on a host that was down: the same steps, but a terminal tab running the harness opens.
  const terminal = pending.view === 'terminal';
  const signInHarness = pending.launchProfile && supportsNamedLaunchProfile(tab.harness) &&
    (tab.harness === 'codex' ? pending.launchProfile.codexHasChatGPT !== true : namedProfileAccountReady(pending.launchProfile, tab.harness) !== true)
    ? tab.harness : null;
  if (pending.phase === 'waiting' || pending.phase === 'checking' || pending.phase === 'starting') {
    return (
      <div
        className="agent-font flex h-full items-center justify-center p-4 text-[length:calc(var(--mono-size)*1.08)] text-dim"
        role="status"
        data-pending-agent={pending.phase}
      >
        {/* While it waits, the workspace shows its host's offline card over this body. */}
        {pending.phase === 'waiting'
          ? terminal
            ? `${label} opens in a terminal in ${pending.cwd} when its host is connected.`
            : `${label} starts in ${pending.cwd} when its host is connected.`
          : pending.phase === 'checking'
            ? `Opening ${label}…`
            : terminal
              ? `Opening ${label} in a terminal…`
              : `Starting ${label}…`}
      </div>
    );
  }
  return (
    <div className="agent-font flex h-full items-center justify-center overflow-auto p-4" data-pending-agent={pending.phase}>
      <div className="flex max-w-xl flex-col gap-3">
        <h2 className="text-[length:calc(var(--mono-size)*1.08)] text-fg">
          {pending.phase === 'error'
            ? terminal
              ? `${label} could not open in a terminal`
              : `${label} could not start`
            : terminal
              ? 'Open this session in a terminal?'
              : 'Start this session?'}
        </h2>
        <div className="text-[length:calc(var(--mono-size)*0.92)] text-dim">
          Directory <span className="break-all font-mono text-fg" data-pending-agent-dir>{pending.cwd}</span>
        </div>
        {pending.launchProfile ? <div className="text-dim">Launch profile <span className="font-mono text-fg">{pending.launchProfile.key}</span></div> : null}
        {!terminal && signInHarness && pending.launchProfile ? (
          <LaunchProfileSignIn
            key={`${pending.launchProfile.namespace}:${pending.launchProfile.generation}:${signInHarness}`}
            harness={signInHarness}
            projectId={projectId}
            hostId={tab.hostId}
            hostName={hostName}
            selection={{ expected: pending.launchProfile }}
            onSignedIn={() => void resolvePending(projectId, tab.agentId)}
          />
        ) : null}
        {pending.phase === 'asking' ? <ConsentDisclosure harness={tab.harness} /> : null}
        {pending.phase === 'error' ? (
          <div role="alert" className="text-[length:calc(var(--mono-size)*0.92)] text-removed">
            {withoutSdkCode(pending.error ?? '')}
          </div>
        ) : null}
        {/* Anthropic's SDK is missing: Install asks in main's own dialog, then the start is tried again. */}
        {pending.phase === 'error' && tab.harness === 'claude' && isClaudeSdkRequired(pending.error) ? (
          <div data-claude-sdk-pending>
            <ClaudeSdkAction state={claudeSdkStateOf(pending.error)} onInstalled={() => void resolvePending(projectId, tab.agentId)} />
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
            {pending.phase === 'error' ? 'Try again' : terminal ? 'Open in terminal' : 'Start'}
          </Button>
          <Button variant="default" onClick={() => cancelPending(projectId, tab.agentId)}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}
