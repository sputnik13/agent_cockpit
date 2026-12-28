import type { ConnectionStatus } from '@shared/providers/types';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME, LOCAL_SHORT_CODE } from '@shared/hosts';
import { HostChip, type HostChipModel } from '../hosts/HostChip';
import { useHostsStore } from '../hosts/hostsStore';

/**
 * A host's chip drawn with ONE presence's state: the project's own connection to that host (its state, reason and
 * since when), never the host link's and never another project's. The identity (name, code, hue, address) is the
 * host's.
 */
export function PresenceHostChip({
  hostId,
  status,
  projectFolder,
  onClick,
  tooltip = true,
}: {
  hostId: string;
  /**
   * The presence's status. Null (nothing was reported for it in this run): the project folder's presence is drawn
   * plain (the project is being opened), any other as not connected (it was never connected), like a tab's
   * strike-through (`tabOffline`).
   */
  status: ConnectionStatus | null;
  projectFolder: boolean;
  onClick?: () => void;
  tooltip?: boolean;
}): JSX.Element {
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId));
  const own = {
    state: status?.state ?? (projectFolder ? null : ('disconnected' as const)),
    detail: status?.detail ?? null,
    since: status?.since ?? null,
  };
  const model: HostChipModel = host
    ? { name: host.name, shortCode: host.shortCode, hue: host.hue, address: host.address, ...own }
    : hostId === LOCAL_HOST_ID
      ? { name: LOCAL_HOST_NAME, shortCode: LOCAL_SHORT_CODE, hue: null, address: null, ...own }
      : { name: 'a host', shortCode: '?', hue: null, address: null, ...own };
  return <HostChip host={model} tooltip={tooltip} {...(onClick ? { onClick } : {})} />;
}

/** A host's display name (the user's, else as typed), by id. */
export function useHostName(hostId: string | null): string {
  return useHostsStore((s) =>
    hostId === null
      ? ''
      : (s.hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'a host')),
  );
}
