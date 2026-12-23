/**
 * Whether a location-addressed read failed because main REFUSED the location (step 4, P4.3), not because the read
 * itself failed there. Main's typed refusals (`electron/main/locations/errors.ts`): `LocationRefusedError` (no record
 * it owns names the location on that host, or the location is malformed) and `HostNotConnectedError` (the host is
 * down; a read never connects it). Electron passes only an invoke error's message to the renderer, so the message
 * prefixes each class writes are matched; a `kind` that did survive (a test double, an in-process call) is read
 * first. A read that fails at a served location (not a git repository, a missing file, a helper error) is NOT a
 * refusal: that read's own view says it failed. `location-read-unsupported` is not one either (only that byte-exact
 * read cannot be served; the text reads can).
 */
import { ipcErrorText } from '@renderer/providerClient/ipcError';

const REFUSAL_KINDS = new Set(['location-refused', 'host-not-connected']);
/** `LocationRefusedError` (`location refused: …`, `invalid location: …`) and `HostNotConnectedError`. */
const REFUSAL_MESSAGE = /^(location refused:|invalid location:|host not connected:)/;

export function isLocationRefusal(err: unknown): boolean {
  const kind = (err as { kind?: unknown } | null)?.kind;
  if (typeof kind === 'string') return REFUSAL_KINDS.has(kind);
  return REFUSAL_MESSAGE.test(ipcErrorText(err).replace(/^[A-Za-z]*Error:\s*/, ''));
}
