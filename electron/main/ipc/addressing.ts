/**
 * Explicit addressing at the IPC boundary. Every provider read, beads write, Download, terminal and mux call
 * names what it acts on: a project (its home), a terminal scope, or a location. Main resolves that address to
 * exactly one live object or refuses with a typed error; it never falls back to the ambient active project, and
 * there is no ambient form: an ESLint rule bans the name the old ambient resolver had, in every file.
 */

/**
 * A request named no project, scope or location. Electron passes only the message to the renderer, so the message
 * names the channel; `kind` tells the refusal apart in main and in tests.
 */
export class AddressRequiredError extends Error {
  readonly kind = 'address-required' as const;
  readonly channel: string;
  constructor(channel: string) {
    super(`${channel}: the request names no project or location (no call resolves through the active project)`);
    this.name = 'AddressRequiredError';
    this.channel = channel;
  }
}

/** The project or scope id a request names; an absent or empty one is refused with `AddressRequiredError`. */
export function requireAddress(value: unknown, channel: string): string {
  if (value === undefined || value === null || value === '') throw new AddressRequiredError(channel);
  if (typeof value !== 'string') throw new Error(`invalid projectId for ${channel}`);
  return value;
}
