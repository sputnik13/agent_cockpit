/**
 * Where a project's agent sessions run (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"): the project's
 * home host (`local`, or the `agent_cockpit_hosts` id of its remote identity, the same id the Hosts dialog shows) and,
 * for a remote one, the typed address it names. In this package a project attaches only its home, so its agent
 * sessions, tab memory and window records are all on it.
 *
 * The address is the TYPED one (user, host, port, identity file as the project names them), never a resolved
 * alias: the consent key is `remote:user@host:port:` of that address, and one host id may cover two aliases (T26).
 */
import { LOCAL_HOST_ID } from '@shared/hosts';
import type { ConnectionSpec, RemoteConnectionSpec } from '@shared/providers/types';
import type { AgentHome } from './agentWindowFacts';
import type { RemoteWindowAddress } from '../store/windows';

export interface ProjectHomesDeps {
  /** The project's stored connection (its home); null when the app does not list it. */
  connectionOf: (projectId: string) => ConnectionSpec | null;
  /** The host record id of a remote identity (creating the record when it has none). */
  hostIdOf: (spec: RemoteConnectionSpec) => string;
}

/** The typed address of a remote spec, as a window record stores it. */
export function typedAddress(spec: RemoteConnectionSpec): NonNullable<AgentHome['conn']> {
  return { user: spec.user, host: spec.host, port: spec.port, ...(spec.identityPath ? { identityPath: spec.identityPath } : {}) };
}

/** Whether two typed addresses (null: local) are the same: user, host, port and identity file as typed. */
export function sameAddress(a: RemoteWindowAddress | null, b: RemoteWindowAddress | null): boolean {
  if (a === null || b === null) return a === b;
  return a.user === b.user && a.host === b.host && a.port === b.port && (a.identityPath ?? null) === (b.identityPath ?? null);
}

/**
 * `homeOf(projectId)`. The host id of an identity is looked up once per identity per run (resolving it reads the SSH
 * configuration); an `~/.ssh/config` change that re-resolves an alias is seen by the next run, as for the Hosts list.
 */
export function projectHomes(deps: ProjectHomesDeps): (projectId: string) => AgentHome | null {
  const ids = new Map<string, string>();
  return (projectId) => {
    const spec = deps.connectionOf(projectId);
    if (!spec) return null;
    if (spec.kind === 'local') return { hostId: LOCAL_HOST_ID, conn: null };
    const conn = typedAddress(spec);
    const k = JSON.stringify(conn);
    let hostId = ids.get(k);
    if (hostId === undefined) {
      hostId = deps.hostIdOf(spec);
      ids.set(k, hostId);
    }
    return { hostId, conn };
  };
}
