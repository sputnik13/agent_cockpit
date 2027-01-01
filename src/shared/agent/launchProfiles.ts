import type { HarnessId } from './types';

/** Keys also name directories in the conventional profile-home layout. */
export const LAUNCH_PROFILE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
export const LAUNCH_PROFILE_GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const LAUNCH_PROFILE_CHANGED = 'The launch profile or host changed. Review the current selection and launch again.';

export type NamedProfileHarness = Extract<HarnessId, 'claude' | 'codex' | 'pi' | 'grok' | 'agy'>;

export function supportsNamedLaunchProfile(harness: HarnessId): harness is NamedProfileHarness {
  return harness === 'claude' || harness === 'codex' || harness === 'pi' || harness === 'grok' || harness === 'agy';
}

export interface LaunchProfileDefinition {
  key: string;
  label: string;
  /** Absolute or ~/ relative on the host that will run the harness. */
  location?: string;
}

export interface LaunchProfileEntry extends LaunchProfileDefinition {
  /** Changes when the entry is replaced or its location is edited. */
  generation: string;
}

export interface LaunchProfileConfiguration {
  profiles: LaunchProfileDefinition[];
  defaultKey: string | null;
}

export interface LaunchProfileRegistry {
  profiles: LaunchProfileEntry[];
  defaultKey: string | null;
}

/** Main's saved evidence that a named window ran in a specific home on its host. */
export interface LaunchProfileBinding {
  key: string;
  generation: string;
  home: string;
  identity: string;
}

/** The launcher needs to identify the binding without receiving the directory on a remote account. */
export interface LaunchProfilePreview {
  hostId: string;
  key: string;
  generation: string;
  namespace: string;
  codexAccountReady?: boolean;
  codexHasChatGPT?: boolean;
  claudeAccountReady?: boolean;
  piAccountReady?: boolean;
  grokAccountReady?: boolean;
  agyAccountReady?: boolean;
}

export function namedProfileAccountReady(preview: LaunchProfilePreview, harness: HarnessId): boolean | undefined {
  if (harness === 'codex') return preview.codexAccountReady;
  if (harness === 'claude') return preview.claudeAccountReady;
  if (harness === 'pi') return preview.piAccountReady;
  if (harness === 'grok') return preview.grokAccountReady;
  if (harness === 'agy') return preview.agyAccountReady;
  return undefined;
}

/** The profile shown by the launcher for this project and host. */
export interface LaunchProfileSelection {
  override?: string;
  expected: LaunchProfilePreview | null;
}

export type ProfileSignInStatus =
  | { state: 'starting' }
  | { state: 'terminal'; chunks: string[]; canOpenBrowser: boolean }
  | { state: 'pending'; code: string }
  | { state: 'awaiting-code' }
  | { state: 'awaiting-browser' }
  | { state: 'submitting' }
  | { state: 'complete' }
  | { state: 'failed'; message: string };

export type ProfileTerminalInput = { data: string } | { cols: number; rows: number };
