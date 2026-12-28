import { describe, expect, it } from 'vitest';
import { HostNotConnectedError, LocationReadUnsupportedError } from '../../../electron/main/locations/errors';
import { LocationService, parseLocation, type OwnedLocation } from '../../../electron/main/locations/service';
import type { Location } from '@shared/hostProject/keys';
import { isLocationRefusal } from './refusal';

/** How an invoke error reaches the renderer: Electron keeps only the message, wrapped (a custom error name may or
 *  may not survive the structured clone, so both spellings are covered). */
const overIpc = (err: Error, name = 'Error'): Error =>
  new Error(`Error invoking remote method 'location:read-file': ${name}: ${err.message}`);

const OWNED: OwnedLocation[] = [
  { projectId: 'p', hostId: 'h1', root: '/srv/p' },
  { projectId: 'p2', hostId: 'h2', root: '/srv/q' },
];
/** Main's own service: the refusals below are produced by it, never typed by hand, so a reworded message in main
 *  breaks this test instead of silently leaving the renderer matching text nothing sends. */
const service = new LocationService({
  owned: () => OWNED,
  knownHostIds: () => ['h1', 'h2'],
  target: (location: Location) => {
    if (location.hostId === 'h2') throw new HostNotConnectedError(location.hostId);
    return { location, reads: {} as never, byteExact: false };
  },
});

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a refusal');
}

/** One real refusal per reason, plus the host that is down. */
const refusals = (): Error[] => [
  thrown(() => parseLocation({ hostId: 'h1', root: 'relative' })), // invalid
  thrown(() => parseLocation('nope')), // invalid
  thrown(() => parseLocation({ hostId: '', root: '/srv/p' })), // invalid (bad host id)
  thrown(() => service.resolve({ hostId: 'h9', root: '/srv/none' })), // unknown-host
  thrown(() => service.resolve({ hostId: 'h2', root: '/srv/p' })), // host-mismatch (h2 is known, the root is h1's)
  thrown(() => service.resolve({ hostId: 'h1', root: '/srv/other' })), // unknown-location
  thrown(() => service.resolve({ hostId: 'h1', root: '/srv/p' }, 'q')), // project-mismatch
  thrown(() => service.target({ hostId: 'h2', root: '/srv/q' })), // host not connected
];

describe('isLocationRefusal', () => {
  it("is true for each of main's typed location refusals, with or without the kind that Electron drops", () => {
    const all = refusals();
    for (const err of all) {
      expect(isLocationRefusal(err), err.message).toBe(true);
      expect(isLocationRefusal(overIpc(err)), err.message).toBe(true);
      expect(isLocationRefusal(overIpc(err, err.name)), err.message).toBe(true);
    }
  });

  it('is false for a read that failed at a served location, and for a byte-exact read it cannot serve', () => {
    for (const err of [
      new Error('fatal: not a git repository (or any of the parent directories): .git'),
      new Error('ENOENT: no such file or directory'),
      new Error('helper unavailable'),
      new Error('session gone: p'),
      new LocationReadUnsupportedError('readFileBytes'),
    ]) {
      expect(isLocationRefusal(err), err.message).toBe(false);
      expect(isLocationRefusal(overIpc(err)), err.message).toBe(false);
    }
    expect(isLocationRefusal('location refused: as a string')).toBe(true);
    expect(isLocationRefusal(null)).toBe(false);
  });

  it('is anchored: a message that only mentions a refusal further in is not one', () => {
    for (const text of [
      'helper said: location refused: no record names /x',
      'fatal: invalid location: not a git repository',
      'cannot open file: host not connected: h1',
    ]) {
      expect(isLocationRefusal(new Error(text)), text).toBe(false);
      expect(isLocationRefusal(overIpc(new Error(text))), text).toBe(false);
    }
  });
});
