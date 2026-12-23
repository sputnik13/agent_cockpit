/**
 * createRemoteTransport — the transport-selection seam.
 *
 * Every remote project gets its own `SharedHostTransport`, a per-project view over
 * the shared SSH connections of its host (`HostLink`, keyed by the resolved user,
 * host, port, identity file and host-key policy). The physical connections are
 * `Ssh2Transport`s, still the only code that touches `ssh2`. Adding an alternate
 * wire (e.g. the separate native-`ssh` proposal) stays one factory change plus one
 * implementation file: it replaces `createConnection` below, with no consumer
 * change. `RemoteProvider` constructs its transport through this factory rather
 * than directly.
 */
import { HostLinkPool } from './hostLink';
import { SharedHostTransport } from './sharedTransport';
import { Ssh2Transport } from './transport';
import type { RemoteTransport } from './transportTypes';

/** One pool for the app: projects on the same host identity share its connections. */
const hostLinks = new HostLinkPool({ createConnection: () => new Ssh2Transport() });

export function createRemoteTransport(): RemoteTransport {
  return new SharedHostTransport(hostLinks);
}
