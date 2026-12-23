/**
 * The host id of a project's connection spec, as the Hosts dialog names it: `local`, or the `agent_cockpit_hosts` id
 * of the spec's SSH pool identity (`hostLinkKey`, the key `HostConnectionManager` gives one `HostConnection`). The
 * record is created on first sight, exactly as `hosts:list` does (step 3c: rows are created on read).
 */
import { LOCAL_HOST_ID, type Location } from '@shared/hostProject/keys';
import type { ConnectionSpec } from '../providers/types';
import { hostLinkKey } from '../providers/remote/hostLink';
import { ensureHostRecords } from '../store/hosts';

export function hostIdOfSpec(spec: ConnectionSpec): string {
  if (spec.kind === 'local') return LOCAL_HOST_ID;
  const key = hostLinkKey(spec);
  const record = ensureHostRecords([key]).find((r) => r.identityKey === key);
  if (!record) throw new Error('no host record for the spec');
  return record.id;
}

/** A project's home location: its spec's host and root. */
export function homeLocationOfSpec(spec: ConnectionSpec): Location {
  return { hostId: hostIdOfSpec(spec), root: spec.kind === 'local' ? spec.rootPath : spec.remotePath };
}
