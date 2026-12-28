/**
 * Where the Claude adapter's SDK module comes from. The packaged app ships no SDK file: it loads `sdk.mjs` from the
 * install in the app's own profile (`userData/sdk/<version>`, outside the asar) by its absolute file URL, which Node
 * never resolves through `node_modules`, `NODE_PATH` or a global prefix, so a copy installed anywhere else on the
 * computer is never picked up. Development (`npm run dev`) and the tests keep resolving the devDependency in the
 * repository's `node_modules`. Types come from that devDependency at build time only (`import type`).
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeSdkRequiredText, type ClaudeSdkState } from '@shared/agent/claudeSdk';

export type ClaudeSdkModule = typeof import('@anthropic-ai/claude-agent-sdk');

/** The installed SDK as the loader needs it. */
export interface InstalledSdk {
  isInstalled(): boolean;
  dir(): string;
  state(): ClaudeSdkState;
}

type Source = { kind: 'node_modules' } | { kind: 'profile'; sdk: InstalledSdk };

const NODE_MODULES: Source = { kind: 'node_modules' };
let pick: () => Source = () => NODE_MODULES;

/**
 * The packaged app (or a development run that asks for it) loads only the profile's install. `when` is asked at each
 * use, so the choice can depend on what is known only once Electron runs (`app.isPackaged`).
 */
export function sdkFromProfileOnly(sdk: InstalledSdk, when: () => boolean = () => true): void {
  pick = () => (when() ? { kind: 'profile', sdk } : NODE_MODULES);
}

/**
 * Whether this run loads the SDK only from the profile: the packaged app always, a development run only when
 * `COCKPIT_CLAUDE_SDK_FROM_PROFILE=1` asks for it (docs/BUILD.md "Claude Agent SDK").
 */
export const loadsSdkFromProfile = (isPackaged: boolean, env: NodeJS.ProcessEnv): boolean =>
  isPackaged || env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'] === '1';

/** Back to the repository's `node_modules` (development and tests). */
export function sdkFromNodeModules(): void {
  pick = () => NODE_MODULES;
}

/** The SDK's state as a start sees it: always installed in development. */
export function claudeSdkState(): ClaudeSdkState {
  const source = pick();
  return source.kind === 'profile' ? source.sdk.state() : { status: 'installed' };
}

/** Whether a Claude view can load the SDK now (no download, no dialog). */
export function claudeSdkReady(): boolean {
  const source = pick();
  return source.kind === 'node_modules' || source.sdk.isInstalled();
}

/** The SDK's entry file of an install directory, as the URL the loader imports. */
export const sdkEntryUrl = (dir: string): string => pathToFileURL(join(dir, 'sdk.mjs')).href;

/** The SDK module; refused (`claude-sdk-required`) when the profile has no complete install. */
export async function loadClaudeSdk(): Promise<ClaudeSdkModule> {
  const source = pick();
  if (source.kind === 'node_modules') return import('@anthropic-ai/claude-agent-sdk');
  const sdk = source.sdk;
  if (!sdk.isInstalled()) throw new Error(claudeSdkRequiredText(sdk.state()));
  return (await import(/* @vite-ignore */ sdkEntryUrl(sdk.dir()))) as ClaudeSdkModule;
}
