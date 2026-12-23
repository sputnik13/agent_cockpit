import { describe, expect, it } from 'vitest';
import {
  HostNotConnectedError,
  LocationReadUnsupportedError,
  LocationRefusedError,
} from '../../../electron/main/locations/errors';
import { isLocationRefusal } from './refusal';

/** How an invoke error reaches the renderer: Electron keeps only the message, wrapped (a custom error name may or
 *  may not survive the structured clone, so both spellings are covered). */
const overIpc = (err: Error, name = 'Error'): Error =>
  new Error(`Error invoking remote method 'location:read-file': ${name}: ${err.message}`);

describe('isLocationRefusal', () => {
  it("is true for each of main's typed location refusals, with or without the kind that Electron drops", () => {
    const refusals = [
      new LocationRefusedError('invalid', 'invalid location: root must be absolute'),
      new LocationRefusedError('unknown-host', 'location refused: unknown host h9'),
      new LocationRefusedError('host-mismatch', 'location refused: /x is not on host h1'),
      new LocationRefusedError('unknown-location', 'location refused: no record names /x'),
      new LocationRefusedError('project-mismatch', 'location refused: not a location of project p'),
      new HostNotConnectedError('h1'),
    ];
    for (const err of refusals) {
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
});
