/**
 * The two state blocks every project panel shares (docs/design/ui-ux-revamp.md, "State blocks"): no project open,
 * and the project's connection is down. Both are pure derivations of the projects and session stores; a panel
 * picks which to show from its own project's status, never from another project's.
 */
import { openLogs, SHOW_IN_LOGS, StateBlock } from '@renderer/ui';
import {
  hostProblemsFilter,
  projectProblemsFilter,
  selectStatus,
  useProjectsStore,
  useSessionStore,
} from '@renderer/providerClient';
import { selectHostOfProject, useHostsStore } from '@renderer/hosts/hostsStore';

/** No project is open: what the panel would show, and how to get there. */
export function NoProjectState({ detail }: { detail: string }): JSX.Element {
  return <StateBlock kind="empty" title="No project open" detail={detail} />;
}

/**
 * The project is disconnected (or its connection failed): nothing is shown rather than old data, and Reconnect is
 * offered. The block only reads the project's own status; main owns the connection state.
 */
export function OfflineState({ projectId, what }: { projectId: string; what: string }): JSX.Element {
  const label = useProjectsStore((s) => s.projects.find((p) => p.id === projectId)?.label ?? 'This project');
  const failed = useSessionStore(selectStatus(projectId))?.state === 'failed';
  const remote = useProjectsStore((s) => s.projects.find((p) => p.id === projectId)?.connection?.kind === 'remote');
  const host = useHostsStore(selectHostOfProject(projectId));
  // "Show in Logs" (package 15): a remote project's host errors and warnings (why the link dropped), else the
  // project's own.
  const logsFilter = remote && host ? hostProblemsFilter(host.hostId, host.name) : projectProblemsFilter(projectId);
  return (
    <StateBlock
      kind="offline"
      title={failed ? `${label} could not connect` : `${label} is disconnected`}
      detail={`Reconnect to see ${what}. Nothing is shown rather than old data.`}
      actions={[
        {
          label: 'Reconnect',
          primary: true,
          onAction: () => void useProjectsStore.getState().reconnect(projectId).catch(() => {}),
        },
        { label: SHOW_IN_LOGS, onAction: () => openLogs(logsFilter) },
      ]}
    />
  );
}
