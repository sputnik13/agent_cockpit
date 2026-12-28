// @vitest-environment node
/**
 * The Claude Agent SDK download into the app's profile, against a stand-in npm registry on 127.0.0.1 and stand-in
 * tarballs built in the test (never the real registry or the real SDK). Each refusal leaves nothing installed and no
 * leftover directory, and a later download installs cleanly.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeSdkStateOf, isClaudeSdkRequired } from '@shared/agent/claudeSdk';
import { fileSdkConsent } from './consent';
import { DOWNLOAD_LIMITS, type FetchFn } from './download';
import { classifyInstallError, ClaudeSdkInstaller, INSTALL_MARKER, type ClaudeSdkInstallerDeps } from './installer';
import { TAR_LIMITS } from './tar';
import {
  closedPort,
  integrityOf,
  paxPath,
  pinFor,
  standInPackage,
  startRegistry,
  STAND_IN_VERSION,
  tgzOf,
  type FakeRegistry,
  type TarSpec,
} from './testing/fakeRegistry';

let work: string;
let registries: FakeRegistry[] = [];

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'acsdk-'));
});
afterEach(async () => {
  await Promise.all(registries.map((r) => r.close()));
  registries = [];
  rmSync(work, { recursive: true, force: true });
});

const sdkRoot = (): string => join(work, 'profile', 'sdk');
const consentPath = (): string => join(work, 'profile', 'claude-sdk-consent.json');

async function registry(b: Parameters<typeof startRegistry>[0]): Promise<FakeRegistry> {
  const r = await startRegistry(b);
  registries.push(r);
  return r;
}

const nodeFetch: FetchFn = (url, init) => fetch(url, init);

function installer(o: Partial<ClaudeSdkInstallerDeps> & { pin: ClaudeSdkInstallerDeps['pin']; registry: string }): {
  sdk: ClaudeSdkInstaller;
  ask: ReturnType<typeof vi.fn>;
} {
  const ask = vi.fn(async () => true);
  const sdk = new ClaudeSdkInstaller({
    root: sdkRoot,
    consent: fileSdkConsent(consentPath),
    fetch: nodeFetch,
    ask,
    ...o,
  });
  return { sdk, ask: (o.ask as ReturnType<typeof vi.fn> | undefined) ?? ask };
}

/** Nothing but the root itself (and no leftover of an install). */
const leftovers = (): string[] => (existsSync(sdkRoot()) ? readdirSync(sdkRoot()) : []);

/** The refusal's state, which must be a failure of `kind`. */
async function refusedAs(p: Promise<unknown>, kind: string): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(isClaudeSdkRequired(err), String(err)).toBe(true);
  expect(claudeSdkStateOf(err)).toMatchObject({ status: 'failed', kind });
}

describe('a download the user agreed to', () => {
  it('installs the verified package into userData/sdk/<version>, runs nothing of it and fetches only its tarball', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    const { sdk, ask } = installer({ pin: pinFor(tgz), registry: reg.url });
    expect(sdk.state()).toEqual({ status: 'missing' });
    const dir = await sdk.ensure('start');
    expect(dir).toBe(join(sdkRoot(), STAND_IN_VERSION));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ version: STAND_IN_VERSION, termsUrl: 'https://code.claude.com/docs/en/legal-and-compliance' });
    expect(readFileSync(join(dir, 'sdk.mjs'), 'utf8')).toContain('STAND_IN');
    expect(readFileSync(join(dir, 'lib', 'chunk.mjs'), 'utf8')).toContain('x = 1');
    // Nothing executable, the install script never ran, and the marker names the pin.
    expect(statSync(join(dir, 'sdk.mjs')).mode & 0o111).toBe(0);
    expect(existsSync(join(dir, 'POSTINSTALL_RAN'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, INSTALL_MARKER), 'utf8'))).toMatchObject({ version: STAND_IN_VERSION, integrity: integrityOf(tgz) });
    expect(sdk.isInstalled()).toBe(true);
    expect(sdk.state()).toEqual({ status: 'installed' });
    // The version document and the one tarball: never an optional per-platform package, never a peer.
    expect(reg.requests).toEqual([
      `/@anthropic-ai/claude-agent-sdk/${STAND_IN_VERSION}`,
      `/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${STAND_IN_VERSION}.tgz`,
    ]);
    expect(leftovers()).toEqual([STAND_IN_VERSION]);
    // The answer is remembered for this version.
    expect(JSON.parse(readFileSync(consentPath(), 'utf8')).versions[STAND_IN_VERSION].choice).toBe('accepted');
    // Only this app's profile was written.
    expect(readdirSync(work)).toEqual(['profile']);
  });

  it('an install already there is used without any network or question', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    await installer({ pin: pinFor(tgz), registry: reg.url }).sdk.ensure('start');
    const before = reg.requests.length;
    const ask = vi.fn(async () => true);
    const again = new ClaudeSdkInstaller({ root: sdkRoot, consent: fileSdkConsent(consentPath), fetch: nodeFetch, ask, pin: pinFor(tgz), registry: reg.url });
    await expect(again.ensure('start')).resolves.toBe(join(sdkRoot(), STAND_IN_VERSION));
    await expect(again.ensure('background')).resolves.toBe(join(sdkRoot(), STAND_IN_VERSION));
    expect(reg.requests.length).toBe(before);
    expect(ask).not.toHaveBeenCalled();
  });

  it('concurrent first uses share one question and one download', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    let answer!: (yes: boolean) => void;
    const ask = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url, ask });
    const a = sdk.ensure('start');
    const b = sdk.ensure('start');
    const c = sdk.ensure('install');
    expect(sdk.busy()).toBe(true);
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    answer(true);
    const dirs = await Promise.all([a, b, c]);
    expect(new Set(dirs).size).toBe(1);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reg.requests.filter((p) => p.endsWith('.tgz'))).toHaveLength(1);
    expect(sdk.busy()).toBe(false);
  });

  it('recovers from an install that did not finish: leftovers and an unmarked directory are replaced', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    mkdirSync(join(sdkRoot(), '.incoming-dead', 'package'), { recursive: true });
    writeFileSync(join(sdkRoot(), '.incoming-dead', 'package', 'sdk.mjs'), 'half');
    // A directory under the version with no marker (never a complete install): never loaded, replaced.
    mkdirSync(join(sdkRoot(), STAND_IN_VERSION), { recursive: true });
    writeFileSync(join(sdkRoot(), STAND_IN_VERSION, 'sdk.mjs'), 'export const STAND_IN = "half";');
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url });
    expect(sdk.isInstalled()).toBe(false);
    await sdk.ensure('start');
    expect(readFileSync(join(sdkRoot(), STAND_IN_VERSION, 'sdk.mjs'), 'utf8')).toContain('"profile"');
    expect(leftovers()).toEqual([STAND_IN_VERSION]);
  });

  it('leftovers are removed by the next attempt even when its download fails', async () => {
    mkdirSync(join(sdkRoot(), '.incoming-dead', 'package'), { recursive: true });
    mkdirSync(join(sdkRoot(), '.stale-dead'), { recursive: true });
    const tgz = tgzOf(standInPackage());
    const { sdk } = installer({ pin: pinFor(tgz), registry: await closedPort() });
    await refusedAs(sdk.ensure('start'), 'offline');
    expect(leftovers()).toEqual([]);
  });

  it('a marker for another pin is not an install of this one', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url });
    await sdk.ensure('start');
    const other = new ClaudeSdkInstaller({
      root: sdkRoot,
      consent: fileSdkConsent(consentPath),
      fetch: nodeFetch,
      ask: async () => false,
      pin: { ...pinFor(tgz), integrity: integrityOf(Buffer.from('another tarball')) },
      registry: reg.url,
    });
    expect(other.isInstalled()).toBe(false);
  });
});

describe('consent: never a download without the yes of main\'s dialog', () => {
  it('a cancel downloads nothing, is remembered, and a later start is refused without asking again; Install asks again', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    const ask = vi.fn(async () => false);
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url, ask });
    const first = await sdk.ensure('start').catch((e: unknown) => e);
    expect(claudeSdkStateOf(first)).toEqual({ status: 'declined' });
    expect(reg.requests).toEqual([]);
    expect(JSON.parse(readFileSync(consentPath(), 'utf8')).versions[STAND_IN_VERSION].choice).toBe('declined');
    expect(sdk.state()).toEqual({ status: 'declined' });
    // A new installer (an app restart) reads the remembered answer: a start asks nothing.
    const ask2 = vi.fn(async () => true);
    const after = new ClaudeSdkInstaller({ root: sdkRoot, consent: fileSdkConsent(consentPath), fetch: nodeFetch, ask: ask2, pin: pinFor(tgz), registry: reg.url });
    expect(claudeSdkStateOf(await after.ensure('start').catch((e: unknown) => e))).toEqual({ status: 'declined' });
    expect(ask2).not.toHaveBeenCalled();
    expect(reg.requests).toEqual([]);
    // Install is the user asking again: the dialog is shown, and a yes installs.
    await after.ensure('install');
    expect(ask2).toHaveBeenCalledTimes(1);
    expect(after.isInstalled()).toBe(true);
  });

  it('a path the user did not ask for (a restore, a view) never asks and never downloads', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    const { sdk, ask } = installer({ pin: pinFor(tgz), registry: reg.url });
    expect(claudeSdkStateOf(await sdk.ensure('background').catch((e: unknown) => e))).toEqual({ status: 'missing' });
    expect(ask).not.toHaveBeenCalled();
    expect(reg.requests).toEqual([]);
    expect(existsSync(consentPath())).toBe(false);
  });

  it('a yes given earlier for this version downloads on the next start without asking again (a Retry)', async () => {
    const tgz = tgzOf(standInPackage());
    const good = await registry({ tgz });
    const down = await closedPort();
    const { sdk, ask } = installer({ pin: pinFor(tgz), registry: down });
    await refusedAs(sdk.ensure('start'), 'offline');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(sdk.state()).toMatchObject({ status: 'failed', kind: 'offline' });
    const retry = new ClaudeSdkInstaller({ root: sdkRoot, consent: fileSdkConsent(consentPath), fetch: nodeFetch, ask, pin: pinFor(tgz), registry: good.url });
    await retry.ensure('install');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.isInstalled()).toBe(true);
  });

  it('an unreadable consent file is no answer: the user is asked', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    mkdirSync(join(work, 'profile'), { recursive: true });
    writeFileSync(consentPath(), '{not json');
    const { sdk, ask } = installer({ pin: pinFor(tgz), registry: reg.url });
    expect(sdk.state()).toEqual({ status: 'missing' });
    await sdk.ensure('start');
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('integrity: the pin AND the registry', () => {
  it('a registry that publishes another integrity than the pin is refused before the tarball is fetched', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz, published: integrityOf(Buffer.from('something else')) });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url });
    await refusedAs(sdk.ensure('start'), 'integrity');
    expect(reg.requests.some((p) => p.endsWith('.tgz'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('bytes that are not the pinned ones are refused, even when the registry publishes them', async () => {
    const pinned = tgzOf(standInPackage());
    const served = tgzOf(standInPackage([{ name: 'package/extra.js', data: 'x' }]));
    // The registry is consistent with what it serves, and both differ from the pin.
    const reg = await registry({ tgz: served, published: `${integrityOf(served)} ${integrityOf(pinned)}` });
    const { sdk } = installer({ pin: pinFor(pinned), registry: reg.url });
    await refusedAs(sdk.ensure('start'), 'integrity');
    expect(leftovers()).toEqual([]);
  });

  it('a download cut short is refused and leaves nothing', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz, truncateBy: 4096 });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url });
    await refusedAs(sdk.ensure('start'), 'interrupted');
    expect(leftovers()).toEqual([]);
  });
});

describe('the network', () => {
  it('a registry that cannot be reached is "offline"', async () => {
    const tgz = tgzOf(standInPackage());
    const { sdk } = installer({ pin: pinFor(tgz), registry: await closedPort() });
    await refusedAs(sdk.ensure('start'), 'offline');
  });

  it('a redirect off the registry host is refused; one within it is followed', async () => {
    const tgz = tgzOf(standInPackage());
    const elsewhere = await registry({ tgz });
    // `localhost` is another host than `127.0.0.1`, as any other name would be.
    const off = await registry({ tgz, redirectTarballTo: elsewhere.url.replace('127.0.0.1', 'localhost') + '/x.tgz' });
    await refusedAs(installer({ pin: pinFor(tgz), registry: off.url }).sdk.ensure('start'), 'refused');
    expect(elsewhere.requests).toEqual([]);
    expect(leftovers()).toEqual([]);
    const other = await registry({ tgz });
    const port = await registry({ tgz, redirectTarballTo: `${other.url}/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${STAND_IN_VERSION}.tgz` });
    // Another port is another origin, too.
    await refusedAs(installer({ pin: pinFor(tgz), registry: port.url }).sdk.ensure('start'), 'refused');
    expect(other.requests).toEqual([]);
    // Within the registry's own origin a redirect is followed.
    const own = await registry({ tgz, redirectTarballTo: '/alias.tgz' });
    const { sdk } = installer({ pin: pinFor(tgz), registry: own.url });
    await sdk.ensure('start');
    expect(sdk.isInstalled()).toBe(true);
    expect(own.requests.at(-1)).toBe('/alias.tgz');
  });

  it('a gzip-encoded answer whose Content-Length is the encoded length installs (fetch decodes it)', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz, gzipMetadata: true });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url });
    await sdk.ensure('start');
    expect(sdk.isInstalled()).toBe(true);
  });

  it('an error status is "http"', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz, metadataStatus: 503 });
    await refusedAs(installer({ pin: pinFor(tgz), registry: reg.url }).sdk.ensure('start'), 'http');
  });

  it('a download over the size cap is refused', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url, downloadLimits: { ...DOWNLOAD_LIMITS, maxTarballBytes: 64 } });
    await refusedAs(sdk.ensure('start'), 'refused');
  });

  it('a declared length over the cap is refused before the body is read', async () => {
    const tgz = tgzOf(standInPackage());
    // Declares far more than it sends: refused on the header, not "cut short" after reading.
    const reg = await registry({ tgz, truncateBy: 1 << 20 });
    const limits = { ...DOWNLOAD_LIMITS, maxTarballBytes: tgz.length + 1024 };
    await refusedAs(installer({ pin: pinFor(tgz), registry: reg.url, downloadLimits: limits }).sdk.ensure('start'), 'refused');
  });

  it('a download over the size cap is refused while it is read, also with no Content-Length', async () => {
    const tgz = tgzOf(standInPackage());
    const reg = await registry({ tgz, chunked: true });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url, downloadLimits: { ...DOWNLOAD_LIMITS, maxTarballBytes: 64 } });
    await refusedAs(sdk.ensure('start'), 'refused');
    // The same chunked answer within the cap installs.
    const ok = installer({ pin: pinFor(tgz), registry: reg.url });
    await ok.sdk.ensure('start');
    expect(ok.sdk.isInstalled()).toBe(true);
  });
});

describe('the package: only regular files and directories under package/', () => {
  const refusedPackage = async (extra: TarSpec[], limits = TAR_LIMITS): Promise<void> => {
    const tgz = tgzOf(standInPackage(extra));
    const reg = await registry({ tgz });
    const { sdk } = installer({ pin: pinFor(tgz), registry: reg.url, tarLimits: limits });
    await refusedAs(sdk.ensure('start'), 'refused');
    expect(leftovers()).toEqual([]);
    expect(readdirSync(work)).toEqual(['profile']);
  };

  it('a path that climbs out of the package', async () => {
    await refusedPackage([{ name: 'package/../../escaped.js', data: 'x' }]);
    expect(existsSync(join(work, 'escaped.js'))).toBe(false);
  });
  it('a path outside package/', () => refusedPackage([{ name: 'other/file.js', data: 'x' }]));
  it('an absolute path', () => refusedPackage([{ name: '/tmp/abs.js', data: 'x' }]));
  it('a pax path that climbs out', () => refusedPackage([paxPath('package/../../pax.js'), { name: 'package/fine.js', data: 'x' }]));
  it('a symbolic link', () => refusedPackage([{ name: 'package/link', type: '2', linkname: '/etc/passwd' }]));
  it('a hard link', () => refusedPackage([{ name: 'package/hard', type: '1', linkname: 'package/sdk.mjs' }]));
  it('a FIFO', () => refusedPackage([{ name: 'package/fifo', type: '6' }]));
  it('a duplicate path (also by case)', () => refusedPackage([{ name: 'package/SDK.mjs', data: 'x' }]));
  it('a file over the per-file cap', () => refusedPackage([{ name: 'package/big.js', data: 'y'.repeat(4096) }], { ...TAR_LIMITS, maxFileBytes: 4000 }));
  it('too many entries', () =>
    refusedPackage(
      Array.from({ length: 10 }, (_, i) => ({ name: `package/f${i}.js`, data: 'x' })),
      { ...TAR_LIMITS, maxEntries: 8 },
    ));
  it('a total over the unpacked cap (a gzip bomb stops in gunzip)', () =>
    refusedPackage([{ name: 'package/zeros.bin', data: Buffer.alloc(200_000) }], { ...TAR_LIMITS, maxUnpackedBytes: 100_000 }));
  it('a package that is not the pinned one', async () => {
    const tgz = tgzOf(standInPackage([], '1.0.0'));
    const reg = await registry({ tgz });
    await refusedAs(installer({ pin: pinFor(tgz), registry: reg.url }).sdk.ensure('start'), 'refused');
  });
});

describe('classifyInstallError', () => {
  it('a full disk (or quota) is "disk-full"; a conflict is "refused"; the detail never holds a path', () => {
    const fsError = (code: string): Error => Object.assign(new Error(`${code}: no space, write '/private/secret/path'`), { code });
    expect(classifyInstallError(fsError('ENOSPC'))).toEqual({ kind: 'disk-full', detail: 'ENOSPC' });
    expect(classifyInstallError(fsError('EDQUOT'))).toEqual({ kind: 'disk-full', detail: 'EDQUOT' });
    expect(classifyInstallError(fsError('EEXIST')).kind).toBe('refused');
    expect(classifyInstallError(fsError('EACCES'))).toEqual({ kind: 'failed', detail: 'EACCES' });
  });
});
