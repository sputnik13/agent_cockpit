/**
 * The app's location service: which locations main owns (every project's home, every window record's
 * location, every stored terminal folder on a project folder's host and every explicit panel pin) and how one is
 * read (this computer's files, or a remote host's helper RPC). Built once in `electron/main/index.ts` after the store is open and handed to `registerIpc`.
 */
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { hostConnections, sessionManager } from '../providers';
import { LocalLocationReads } from '../providers/local/locationReads';
import { RemoteLocationReads, type LocationSftp } from '../providers/remote/locationReads';
import { RemoteProvider } from '../providers/remote';
import { listTerminalFolderPlacesOn } from '../store/folders';
import { listHostRecords } from '../store/hosts';
import { listProjectMetaOn } from '../store/projectMeta';
import { listProjects } from '../store/projects';
import { getDb } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { HostNotConnectedError } from './errors';
import { lenderOrder, sftpOnHostOf } from './sftpBorrow';
import { homeLocationOfSpec } from './hostIds';
import { LocationService, ownedLocationsOf, type OwnedLocation } from './service';

/** The explicit panel pins stored in the project meta table. */
function panelPins(): OwnedLocation[] {
  const pins: OwnedLocation[] = [];
  for (const meta of listProjectMetaOn(getDb())) {
    const p = meta.panelLocation;
    if (p?.mode === 'pinned') pins.push({ projectId: meta.projectId, hostId: p.hostId, root: p.root });
  }
  return pins;
}

/** Every location a record main owns names (the store's projects, window records, terminal folders and panel pins). */
export function ownedLocations(): OwnedLocation[] {
  const db = getDb();
  return ownedLocationsOf(
    listProjects(),
    listWindowsOn(db).records,
    homeLocationOfSpec,
    panelPins(),
    listTerminalFolderPlacesOn(db),
  );
}

export function sftpOnHost(hostKey: string): LocationSftp | null {
  return sftpOnHostOf(
    lenderOrder(sessionManager.listOpen(), sessionManager.listScopes())
      .map((id) => sessionManager.get(id))
      .filter((p) => p instanceof RemoteProvider),
    hostKey,
  );
}

export function createLocationService(): LocationService {
  return new LocationService({
    owned: ownedLocations,
    knownHostIds: () => [LOCAL_HOST_ID, ...listHostRecords().map((r) => r.id)],
    target: (location) => {
      if (location.hostId === LOCAL_HOST_ID) {
        return { location, reads: new LocalLocationReads(location.root), byteExact: true };
      }
      const record = listHostRecords().find((r) => r.id === location.hostId);
      const host = record ? hostConnections.peek(record.identityKey) : undefined;
      // Never connects: a host nobody connected (or one that is down) refuses the read.
      if (!host || !host.isUp()) throw new HostNotConnectedError(location.hostId);
      // The helper RPC is the host's; the byte-exact reads borrow a connected project's SFTP on the host, looked up
      // again at each read (refused, `location-read-unsupported`, when none is connected then).
      const borrow = (): LocationSftp | null => sftpOnHost(host.key);
      return {
        location,
        reads: new RemoteLocationReads(location.root, () => host.rpc(), borrow),
        byteExact: borrow() !== null,
      };
    },
  });
}

export { LocationService } from './service';
