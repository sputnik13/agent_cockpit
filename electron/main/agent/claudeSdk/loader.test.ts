// @vitest-environment node
/**
 * Where the Claude adapter's SDK comes from: in the packaged app only the install in the app's profile, by its file
 * URL, never a copy anywhere else (a global prefix, `NODE_PATH`, a `node_modules` above the profile), and never the
 * repository's devDependency; in development the devDependency. Stand-in SDK files only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeSdkStateOf } from '@shared/agent/claudeSdk';
import { claudeSdkReady, claudeSdkState, loadClaudeSdk, sdkEntryUrl, sdkFromNodeModules, sdkFromProfileOnly } from './loader';
import { fileSdkConsent } from './consent';
import { ClaudeSdkInstaller } from './installer';
import { pinFor, standInPackage, standInSdk, startRegistry, STAND_IN_VERSION, tgzOf, type FakeRegistry } from './testing/fakeRegistry';

let work: string;
let reg: FakeRegistry | null = null;
const nodePathBefore = process.env['NODE_PATH'];

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'acsdl-'));
});
afterEach(async () => {
  sdkFromNodeModules();
  if (nodePathBefore === undefined) delete process.env['NODE_PATH'];
  else process.env['NODE_PATH'] = nodePathBefore;
  await reg?.close();
  reg = null;
  rmSync(work, { recursive: true, force: true });
});

/** A copy of the stand-in SDK under `<dir>/node_modules/@anthropic-ai/claude-agent-sdk`, as a global install has. */
function otherCopy(dir: string, who: string): void {
  const pkg = join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: STAND_IN_VERSION, type: 'module', main: 'sdk.mjs', exports: { '.': './sdk.mjs' } }));
  writeFileSync(join(pkg, 'sdk.mjs'), standInSdk(who));
}

async function profileInstaller(): Promise<ClaudeSdkInstaller> {
  const tgz = tgzOf(standInPackage());
  reg = await startRegistry({ tgz });
  // The profile sits inside a directory that ALSO has a node_modules copy, and NODE_PATH names another one.
  return new ClaudeSdkInstaller({
    root: () => join(work, 'home', 'profile', 'sdk'),
    consent: fileSdkConsent(() => join(work, 'home', 'profile', 'claude-sdk-consent.json')),
    fetch: (url, init) => fetch(url, init),
    ask: async () => true,
    pin: pinFor(tgz),
    registry: reg.url,
  });
}

describe('the packaged app loads only the profile install', () => {
  it('refuses while the profile has no install, though other copies exist on the computer; then loads the profile one', async () => {
    otherCopy(join(work, 'global'), 'global');
    otherCopy(join(work, 'home'), 'above-profile');
    process.env['NODE_PATH'] = join(work, 'global', 'node_modules');
    const sdk = await profileInstaller();
    sdkFromProfileOnly(sdk);
    expect(claudeSdkReady()).toBe(false);
    expect(claudeSdkState()).toEqual({ status: 'missing' });
    const refused = await loadClaudeSdk().catch((e: unknown) => e);
    expect(claudeSdkStateOf(refused)).toEqual({ status: 'missing' });
    await sdk.ensure('start');
    expect(claudeSdkReady()).toBe(true);
    const mod = (await loadClaudeSdk()) as unknown as { STAND_IN: string };
    expect(mod.STAND_IN).toBe('profile');
    expect(sdkEntryUrl(sdk.dir())).toBe(pathToFileURL(join(work, 'home', 'profile', 'sdk', STAND_IN_VERSION, 'sdk.mjs')).href);
  });

  it('a directory without the install marker is never loaded', async () => {
    const sdk = await profileInstaller();
    mkdirSync(sdk.dir(), { recursive: true });
    writeFileSync(join(sdk.dir(), 'sdk.mjs'), standInSdk('unmarked'));
    sdkFromProfileOnly(sdk);
    expect(claudeSdkReady()).toBe(false);
    await expect(loadClaudeSdk()).rejects.toThrow('claude-sdk-required');
  });
});

describe('development', () => {
  it("resolves the repository's devDependency and reports the SDK installed", async () => {
    sdkFromNodeModules();
    expect(claudeSdkReady()).toBe(true);
    expect(claudeSdkState()).toEqual({ status: 'installed' });
    const mod = await loadClaudeSdk();
    expect(typeof mod.query).toBe('function');
    expect((mod as unknown as { STAND_IN?: string }).STAND_IN).toBeUndefined();
  });
});
