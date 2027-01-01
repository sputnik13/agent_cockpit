import { createHash } from 'node:crypto';

/**
 * The profile hash scopes every broker call: list, stop, collect and attach see only
 * the brokers started with the same hash. Derived from the app profile's identity
 * (its userData path), so a restart of the same profile finds its sessions again and
 * another profile never does.
 */
export const profileHash = (profileId: string): string =>
  createHash('sha256').update(`agent-cockpit:${profileId}`).digest('hex');

/** Must match the host helper's profileBrokerNamespace. */
export const launchProfileBrokerNamespace = (appProfile: string, home: string, identity: string): string =>
  createHash('sha256').update(`agent-cockpit:launch-profile\0${appProfile}\0${home}\0${identity}`).digest('hex');

// The helper accepts up to 64, but its socket path (/tmp/cockpit-agent-<uid>/<hash16>/<id>/broker.sock)
// must stay under 100 bytes, so the client allows what always fits.
export const BROKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,39}$/;
export const PROFILE_HASH_RE = /^[0-9a-f]{8,64}$/;
