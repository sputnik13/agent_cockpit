import { LAUNCH_PROFILE_CHANGED, type LaunchProfileBinding, type LaunchProfileEntry } from '@shared/agent/launchProfiles';
import type { BrokerClient } from './host/broker/client';
import type { NamedAgentWindow } from '../store/namedAgentWindows';

interface ProfileHost {
  /** Cockpit has already authorized this project's presence on the selected host. */
  helper: Pick<BrokerClient, 'resolveLaunchProfile'>;
  /** Re-read the registry and project defaults after the asynchronous helper response. */
  select(override?: string): LaunchProfileEntry | null;
  configured?(): LaunchProfileEntry[];
  assertCurrent?(): void;
}

/** A display name or registry order does not change the host paths that must be checked together. */
export const launchProfileLocations = (entries: LaunchProfileEntry[]): string =>
  JSON.stringify(entries.map(({ key, generation }) => [key, generation]).sort());

/** Resolves a new launch's effective profile without relying on the desktop account's paths. */
export async function bindLaunchProfile(host: ProfileHost, override?: string): Promise<LaunchProfileBinding | null> {
  const entry = host.select(override);
  if (!entry) return null;
  const { key, generation, location } = entry;
  const configured = host.configured?.();
  const others = configured?.filter((profile) => profile.key !== key).map(({ key, location }) => ({ key, location }));
  const resolved = await (others?.length ? host.helper.resolveLaunchProfile(key, location, others) : host.helper.resolveLaunchProfile(key, location));
  host.assertCurrent?.();
  const current = host.select(override);
  const sameLocations = !configured || launchProfileLocations(configured) === launchProfileLocations(host.configured?.() ?? []);
  if (current?.key !== key || current.generation !== generation || !sameLocations) {
    throw new Error(LAUNCH_PROFILE_CHANGED);
  }
  return { ...resolved, key, generation };
}

/** Restores against the original key, generation and physical home regardless of today's defaults. */
export async function verifySavedLaunchProfile(host: ProfileHost, expected: LaunchProfileBinding): Promise<LaunchProfileBinding> {
  if (host.select(expected.key)?.generation !== expected.generation) throw new Error('The saved launch profile has been replaced');
  const resolved = await bindLaunchProfile(host, expected.key);
  if (resolved?.generation !== expected.generation || resolved.home !== expected.home || resolved.identity !== expected.identity) {
    throw new Error('The saved launch profile home changed. This window still belongs to its original home.');
  }
  return resolved;
}

export function requireNamedWindow(
  record: NamedAgentWindow | null, projectId: string, hostId: string, binding?: LaunchProfileBinding,
): NamedAgentWindow {
  if (!record || record.projectId !== projectId || record.hostId !== hostId || record.facts.closed) {
    throw new Error('Named agent window is unavailable on this host');
  }
  if (binding && (
    record.binding.key !== binding.key || record.binding.generation !== binding.generation ||
    record.binding.home !== binding.home || record.binding.identity !== binding.identity
  )) {
    throw new Error('The saved launch profile changed while the window was being restored');
  }
  return record;
}

export async function recheckNamedWindow(
  host: ProfileHost, read: () => NamedAgentWindow | null, projectId: string, hostId: string,
): Promise<{ record: NamedAgentWindow; binding: LaunchProfileBinding }> {
  const saved = requireNamedWindow(read(), projectId, hostId);
  const binding = await verifySavedLaunchProfile(host, saved.binding);
  host.assertCurrent?.();
  const record = requireNamedWindow(read(), projectId, hostId, binding);
  return { record, binding };
}
