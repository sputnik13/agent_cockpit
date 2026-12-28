/**
 * The borrowed SFTP of a remote location: binary preview and Download by location go over the SFTP of
 * a connected project's own transport on the location's host (the host's transport stays private to
 * `HostConnection`).
 */
import type { LocationSftp } from '../providers/remote/locationReads';

/** A session's provider that can lend its SFTP for a location on its host (a `RemoteProvider`). */
export interface SftpLender {
  locationSftp(hostKey: string): LocationSftp | null;
}

/**
 * The order sessions are asked to lend in: the project folder sessions first, in `listOpen()` order, then every
 * other session (`listScopes()`: a project's presence on a host other than its folder's). A location shown through
 * such a presence may have no project folder session on its host to borrow from.
 */
export function lenderOrder(open: readonly string[], scopes: readonly string[]): string[] {
  const first = new Set(open);
  return [...open, ...scopes.filter((id) => !first.has(id))];
}

/**
 * SFTP for a byte-exact read of a remote location: the own transport of the FIRST connected remote
 * session on that host, in {@link lenderOrder} (location reads carry no project, so none is preferred). The host's
 * transport stays private to `HostConnection`; every project on the host reaches the same account on the same
 * machine. Null when no project there is connected.
 */
export function sftpOnHostOf(providers: Iterable<unknown>, hostKey: string): LocationSftp | null {
  for (const provider of providers) {
    if (!provider || typeof (provider as Partial<SftpLender>).locationSftp !== 'function') continue;
    const sftp = (provider as SftpLender).locationSftp(hostKey);
    if (sftp) return sftp;
  }
  return null;
}

