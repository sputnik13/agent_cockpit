/**
 * The per-directory consent record for agent sessions (docs/design/unified-tabs.md
 * "Launch and consent"). Starting a harness session approves the directory it runs in
 * (project settings, hooks, plugins and MCP servers load); the app asks once per
 * (harness, directory) and remembers the answer here, in its own settings file
 * (`config.json` in the user-data profile, key `agentConsent`). Nothing is ever written to
 * a harness's own configuration or trust list.
 *
 * Main owns path resolution: every directory is resolved with `fs.realpath` before it is
 * compared or stored, so a symlink and its target are one directory, while a subdirectory
 * or a worktree is a different directory and asks on its own. A directory that does not
 * exist never matches (a record for a deleted directory is shown as missing and ignored).
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { AGENT_CONSENT_REQUIRED, HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import type { AgentConsentEntry } from '@shared/ipc/channels';
import { dangerousDefaults, parseAgentPermissions } from '@shared/agent/permissions';
import type { AgentConsent, AppSettings } from '@shared/settings';

export interface ConsentStore {
  load(): AppSettings;
  save(patch: Partial<AppSettings>): AppSettings;
}

/** The real path of an existing directory, or null (relative, missing, or not a directory). */
export async function resolveDirectory(dir: string): Promise<string | null> {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return null;
  try {
    const real = await realpath(dir);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Where a directory lives. A remote directory is resolved on its own host (its real path is
 * whatever the host says) and is stored under a prefix naming that host, so a remote path
 * never matches a local one or another host's.
 */
export interface ConsentScope {
  /** Empty for the local machine; `remote:user@host:port:` for a host. */
  prefix: string;
  /** The real path of an existing directory there, or null. */
  resolve(dir: string): Promise<string | null>;
}

/** Every stored remote entry starts with this. */
export const REMOTE_PREFIX = 'remote:';

export const LOCAL_SCOPE: ConsentScope = { prefix: '', resolve: resolveDirectory };

export async function checkConsent(
  store: ConsentStore,
  harness: HarnessId,
  dir: string,
  scope: ConsentScope = LOCAL_SCOPE,
): Promise<{ consented: boolean; path: string | null }> {
  const path = await scope.resolve(dir);
  if (path === null) return { consented: false, path: null };
  return { consented: store.load().agentConsent[harness].includes(scope.prefix + path), path };
}

/**
 * The directory a harness may run in: resolved with realpath ONCE, then checked against the consent record
 * under that resolved path. The caller starts the harness in the RESOLVED path, so a symlink swapped after
 * the check cannot redirect it to an unapproved directory. Shared by `agent:start` / `agent:restart` and by a
 * harness terminal window, so every way of starting a harness answers to the same record.
 */
export async function consentedRoot(
  store: ConsentStore,
  harness: HarnessId,
  dir: string,
  scope: ConsentScope = LOCAL_SCOPE,
): Promise<string> {
  const real = await scope.resolve(dir);
  if (real === null) throw new Error(`not a directory: ${dir}`);
  if (!store.load().agentConsent[harness].includes(scope.prefix + real)) {
    throw new Error(`${AGENT_CONSENT_REQUIRED}: ${HARNESS_LABELS[harness]} is not approved to run in ${real}`);
  }
  return real;
}

/** Records approval of `dir`; throws when it is not an existing absolute directory. */
export async function recordConsent(
  store: ConsentStore,
  harness: HarnessId,
  dir: string,
  scope: ConsentScope = LOCAL_SCOPE,
): Promise<string> {
  const path = await scope.resolve(dir);
  if (path === null) throw new Error(`not a directory: ${dir}`);
  const cur = store.load().agentConsent;
  const stored = scope.prefix + path;
  if (!cur[harness].includes(stored)) {
    store.save({ agentConsent: { ...cur, [harness]: [...cur[harness], stored] } });
  }
  return path;
}

/** Forgets one approval. The path is the stored (resolved) one; it need not exist. */
export function removeConsent(store: ConsentStore, harness: HarnessId, path: string): void {
  const cur = store.load().agentConsent;
  if (!cur[harness].includes(path)) return;
  store.save({ agentConsent: { ...cur, [harness]: cur[harness].filter((p) => p !== path) } });
}

export async function listConsent(store: ConsentStore): Promise<AgentConsentEntry[]> {
  const all: AgentConsent = store.load().agentConsent;
  const entries: AgentConsentEntry[] = [];
  for (const harness of HARNESS_IDS) {
    for (const path of all[harness]) {
      // A host's directory cannot be checked from here: it is listed as existing.
      entries.push({ harness, path, exists: path.startsWith(REMOTE_PREFIX) || (await resolveDirectory(path)) !== null });
    }
  }
  return entries;
}

/**
 * A settings patch without the consent key: only this module writes consent records. A patch that
 * names agent permission defaults must name valid ones: an unknown value is refused, not saved as the
 * default (the stored file is still normalized on read). A patch that holds ANY dangerous value is
 * refused, the shipped default's Codex Auto-review included, whatever is in force: a dangerous default
 * is written only by `agent:set-permission-defaults`.
 */
export function withoutConsent(patch: Partial<AppSettings>): Partial<AppSettings> {
  const { agentConsent: _owned, ...rest } = patch;
  void _owned;
  if ('agentPermissions' in rest) {
    const parsed = parseAgentPermissions(rest.agentPermissions);
    if (!parsed) throw new Error('invalid agent permission defaults');
    // A dangerous default needs the user's confirm, which only agent:set-permission-defaults carries.
    if (dangerousDefaults(parsed).length > 0) {
      throw new Error('a dangerous agent permission default needs an explicit confirmation');
    }
    rest.agentPermissions = parsed;
  }
  return rest;
}
