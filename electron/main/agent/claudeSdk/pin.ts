/**
 * The one Claude Agent SDK this build downloads and loads: version, the npm `dist.integrity` (sha512 SRI) of its
 * tarball and its unpacked size, all in `pin.json` (one flat object a version bump rewrites). The same version is the
 * `devDependencies` pin in `package.json` (types and the Claude CLI floor test read it from `node_modules`); a test
 * fails when the two differ, or when the integrity is not `package-lock.json`'s.
 */
import pinJson from './pin.json';

export interface ClaudeSdkPin {
  version: string;
  /** `sha512-<base64>`: the registry's `dist.integrity` of the tarball. */
  integrity: string;
  /** The package's unpacked size in bytes (what the download dialog says it takes on disk). */
  unpackedBytes: number;
}

export const CLAUDE_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
/** The public npm registry: the only place the SDK is fetched from. */
export const NPM_REGISTRY = 'https://registry.npmjs.org';

const SEMVER = /^\d+\.\d+\.\d+$/;
const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** The pin, checked: a malformed `pin.json` fails at load, never at download. */
export function checkPin(v: unknown): ClaudeSdkPin {
  const o = v as Partial<ClaudeSdkPin> | null;
  if (!o || typeof o.version !== 'string' || !SEMVER.test(o.version)) throw new Error('pin.json: invalid version');
  if (typeof o.integrity !== 'string' || !SHA512_SRI.test(o.integrity)) throw new Error('pin.json: invalid integrity');
  if (typeof o.unpackedBytes !== 'number' || !Number.isSafeInteger(o.unpackedBytes) || o.unpackedBytes <= 0) {
    throw new Error('pin.json: invalid unpackedBytes');
  }
  return { version: o.version, integrity: o.integrity, unpackedBytes: o.unpackedBytes };
}

export const CLAUDE_SDK_PIN: ClaudeSdkPin = checkPin(pinJson);

/** The registry's document of one version (its `dist.integrity` is checked against the pin). */
export const metadataUrl = (registry: string, version: string): string => `${registry}/${CLAUDE_SDK_PACKAGE}/${version}`;

/** The tarball, built here from the registry and version (never taken from the registry's answer). */
export const tarballUrl = (registry: string, version: string): string =>
  `${registry}/${CLAUDE_SDK_PACKAGE}/-/claude-agent-sdk-${version}.tgz`;
