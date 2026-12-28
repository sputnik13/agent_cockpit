/**
 * The state blocks every project panel shares (docs/design/ui-ux-revamp.md, "State blocks"): no project open, and
 * the connection that reaches what the panel shows is down. All are pure derivations of the projects, navigation and
 * presence stores; a panel picks which to show from the presence that reaches ITS project's shown location
 * ({@link useShownOffline}), never from another project's and never from a host the location is not on.
 */
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import type { ConnectionState } from '@shared/providers/types';
import { openLogs, SHOW_IN_LOGS, showToast, StateBlock } from '@renderer/ui';
import {
  hostProblemsFilter,
  projectProblemsFilter,
  selectStatus,
  usePresenceStore,
  useProjectsStore,
  useSessionStore,
} from '@renderer/providerClient';
import { ipcErrorText } from '@renderer/providerClient/ipcError';
import { selectHostOfProject, useHostsStore } from '@renderer/hosts/hostsStore';
import { reconnectPresence } from '@renderer/presence/reconnect';
import { reachScopeOf, useActiveScope } from './navigationStore';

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

/** The presence that reaches the active project's shown location, when it is down. */
export interface ShownOffline {
  projectId: string;
  /** The host the shown location is on. */
  hostId: string;
  /** The shown directory. */
  root: string;
  /** Reached through the project's own presence (the location is on the project folder's host). */
  projectFolder: boolean;
  state: ConnectionState | null;
  /** Main's reason for the state, when it gave one. */
  reason: string | null;
}

/**
 * Whether the presence that reaches a shown location is DOWN, so the panel shows the offline block in place of any
 * data. The project's own presence: disconnected or failed (before main reported anything the project is still
 * being opened). A presence on another host: also when main never reported one in this run (nothing is connecting
 * it), exactly as a tab on that host is struck through.
 */
export function shownIsOffline(projectFolder: boolean, state: ConnectionState | null): boolean {
  if (state === 'disconnected' || state === 'failed') return true;
  return state === null && !projectFolder;
}

/**
 * The active project's shown location when the presence that reaches it is down; null while it is connected or on
 * its way (and with no project). Changes, Explorer and Workgraph read their offline state from this, so a location
 * on a host that is down shows that host's block and never another location's data, whatever the project's other
 * hosts are doing.
 */
export function useShownOffline(): ShownOffline | null {
  const scope = useActiveScope();
  const scopeId = scope ? reachScopeOf(scope) : null;
  const status = usePresenceStore((s) => (scopeId ? (s.statuses[scopeId] ?? null) : null));
  if (!scope || scopeId === null) return null;
  const projectFolder = scopeId === scope.projectId;
  const state = status?.state ?? null;
  if (!shownIsOffline(projectFolder, state)) return null;
  return {
    projectId: scope.projectId,
    hostId: scope.location?.hostId ?? scope.home?.hostId ?? LOCAL_HOST_ID,
    root: scope.location?.root ?? '',
    projectFolder,
    state,
    reason: status?.detail ?? null,
  };
}

/** A shown location on another host whose presence is on its way. */
export interface ShownConnecting {
  hostId: string;
  root: string;
}

/**
 * Whether a presence that reaches a shown location is ON ITS WAY: a presence on another host than the project
 * folder's that is `connecting` or `reconnecting`. Nothing is read through it yet (its slices were cleared, and a
 * read would be refused "host not connected"), so the panel says it is connecting in place of an empty list or an
 * error. The project's own presence is not asked here: its panels behave as they always did while it connects.
 */
export function shownIsConnecting(projectFolder: boolean, state: ConnectionState | null): boolean {
  return !projectFolder && (state === 'connecting' || state === 'reconnecting');
}

/** The active project's shown location when it is on another host whose presence is on its way; else null. */
export function useShownConnecting(): ShownConnecting | null {
  const scope = useActiveScope();
  const scopeId = scope ? reachScopeOf(scope) : null;
  const state = usePresenceStore((s) => (scopeId ? (s.statuses[scopeId]?.state ?? null) : null));
  if (!scope || scopeId === null || !scope.location) return null;
  if (!shownIsConnecting(scopeId === scope.projectId, state)) return null;
  return { hostId: scope.location.hostId, root: scope.location.root };
}

/** The block a panel shows while the host its location is on is being connected. */
export function ShownConnectingState({ connecting }: { connecting: ShownConnecting }): JSX.Element {
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === connecting.hostId));
  const name = host?.name ?? (connecting.hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'the host');
  return (
    <StateBlock kind="loading" title={`Connecting to ${name}…`} detail={`The panels show ${connecting.root} on ${name}.`} />
  );
}

/**
 * The offline block of a panel: the project's own (its folder's host is down) or, for a location on another host,
 * that host's, with its reason and a Reconnect that connects THAT presence (`windows:create` with `connectOnly`, the
 * one Reconnect every surface uses).
 */
export function ShownOfflineState({ offline, what }: { offline: ShownOffline; what: string }): JSX.Element {
  if (offline.projectFolder) return <OfflineState projectId={offline.projectId} what={what} />;
  return <HostOfflineState offline={offline} what={what} />;
}

function HostOfflineState({ offline, what }: { offline: ShownOffline; what: string }): JSX.Element {
  const { projectId, hostId, root } = offline;
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId));
  const name = host?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'The host');
  const reason = offline.reason ?? host?.detail ?? null;
  const reconnect = (): void => {
    void reconnectPresence(projectId, hostId, root)
      .then((refusal) => {
        if (refusal) showToast({ tone: 'error', message: `Could not connect to ${name}`, detail: refusal.message });
      })
      .catch((err: unknown) => {
        showToast({ tone: 'error', message: `Could not connect to ${name}`, detail: ipcErrorText(err) });
      });
  };
  return (
    <StateBlock
      kind="offline"
      title={offline.state === 'failed' ? `${name} could not connect` : `${name} is not connected`}
      detail={`${reason ? `${reason}. ` : ''}The panels show ${root} on ${name}. Reconnect to see ${what}. Nothing is shown rather than old data.`}
      actions={[
        { label: 'Reconnect', primary: true, onAction: reconnect },
        { label: SHOW_IN_LOGS, onAction: () => openLogs(hostProblemsFilter(hostId, name)) },
      ]}
    />
  );
}
