import { sep } from 'node:path';

/**
 * A file inside a packaged app's `app.asar` cannot be exec'd; electron-builder
 * places `asarUnpack` matches beside it in `app.asar.unpacked`. Returns that
 * path for a file resolved inside an asar, and undefined otherwise (not packaged:
 * the SDK's own resolution is already right).
 */
export function unpackedAsarPath(resolved: string, separator: string = sep): string | undefined {
  const marker = `${separator}app.asar${separator}`;
  const at = resolved.indexOf(marker);
  if (at < 0) return undefined;
  return `${resolved.slice(0, at)}${separator}app.asar.unpacked${separator}${resolved.slice(at + marker.length)}`;
}
