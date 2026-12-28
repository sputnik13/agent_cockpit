/**
 * Typed refusals of a location-addressed call. Each carries a `kind` discriminant for in-process callers and tests.
 * It does NOT reach the renderer: Electron passes only an invoke error's message across IPC, so the renderer
 * (`isLocationRefusal`, `src/renderer/locations/refusal.ts`) recognises a refusal by the message prefixes written
 * here; reword one and that matcher must change with it (`refusal.test.ts` builds its cases from these classes).
 */

/** Why a named location was refused. */
export type LocationRefusalReason =
  /** Not a `{hostId, root}` with a non-empty host id and an absolute root. */
  | 'invalid'
  /** No record main owns names this host. */
  | 'unknown-host'
  /** The root is a location main owns, but on another host. */
  | 'host-mismatch'
  /** The host is known, but no record main owns has this root on it. */
  | 'unknown-location'
  /** The call also named a project, and the location is not one of that project's. */
  | 'project-mismatch';

export class LocationRefusedError extends Error {
  readonly kind = 'location-refused' as const;
  readonly reason: LocationRefusalReason;
  constructor(reason: LocationRefusalReason, message: string) {
    super(message);
    this.name = 'LocationRefusedError';
    this.reason = reason;
  }
}

/** The location's host is known but not connected; a read never connects it. */
export class HostNotConnectedError extends Error {
  readonly kind = 'host-not-connected' as const;
  readonly hostId: string;
  constructor(hostId: string) {
    super(`host not connected: ${hostId}`);
    this.name = 'HostNotConnectedError';
    this.hostId = hostId;
  }
}

/** A read this location's surface cannot serve (a remote location has no SFTP of its own yet). */
export class LocationReadUnsupportedError extends Error {
  readonly kind = 'location-read-unsupported' as const;
  constructor(what: string) {
    super(`not available by location: ${what}`);
    this.name = 'LocationReadUnsupportedError';
  }
}
