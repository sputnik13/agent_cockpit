import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app, net } from 'electron';
import { localHelperPath } from '../callback/cliLink';
import { resolveCallbackEnvironment } from '../callback/resolveEnvironment';
import { localCallbackEnvironment, sessionManager } from '../providers';
import { helperDistDir } from '../providers/remote/helper';
import { RemoteProvider } from '../providers/remote';
import { LocalProvider } from '../providers/local';
import { logger } from '../logger';
import type { AgentPanesReport } from '@shared/agent/panes';
import { DEFAULT_PI_TOOL_ACCESS, PI_FALLBACK_TOOL_ACCESS, type PiToolAccess } from '@shared/agent/permissions';
import { consentedRoot, LOCAL_SCOPE, REMOTE_PREFIX, type ConsentScope } from './consent';
import { BrokerClient, LocalBrokerSpawn, profileHash } from './host/broker';
import { findGrokExe } from './grokExe';
import { terminalHeldSessions } from './terminalHolds';
import { grokTerminalStarting, type GrokOpenDeps, type HarnessExe, type HarnessHost } from '../ipc/harnessTerminal';
import { cleanHostPath, isLaunchableExe, unusableExe } from '@shared/agent/terminalCommand';
import { cursorAgentTerminalOnly } from '@shared/agent/grok';
import type { HarnessAvailability, HarnessId } from '@shared/agent/types';
import { LAUNCH_PROFILE_CHANGED, supportsNamedLaunchProfile, type LaunchProfileBinding, type LaunchProfilePreview, type LaunchProfileSelection } from '@shared/agent/launchProfiles';
import type { AgentWindowInfo } from '@shared/windows';
import { adapterFor } from './host/adapters';
import { scrubHostEnv } from './hostEnv';
import { BrokerAgentManager, type ResolvedAgentLaunch } from './brokerManager';
import { MuxAgentPanes } from './muxPanes';
import { agentWindowFacts } from './agentWindowFacts';
import { projectHomes, typedAddress } from './agentHome';
import { WindowRegistry } from './windowRegistry';
import { getProject, listProjects } from '../store/projects';
import { ensureHostRecords } from '../store/hosts';
import { getDb } from '../store/sqlite';
import { bindLaunchProfile, launchProfileLocations, recheckNamedWindow, requireNamedWindow } from './launchProfileBinding';
import { readLaunchProfilesOn, resolveLaunchProfileOn } from '../store/launchProfiles';
import { deleteNamedAgentWindowOn, heldNamedAgentSessionsOn, insertNamedAgentWindowOn, listNamedAgentWindowsOn, readNamedAgentWindowOn, withNamedAgentWindows } from '../store/namedAgentWindows';
import { launchProfileBrokerNamespace } from './host/broker/profile';
import { MODEL_META_KEYS, getModelMetaOn, setModelMetaOn } from '../store/modelMeta';
import { hostLinkKey } from '../providers/remote/hostLink';
import { SESSION_RECORD_LIMIT, filePermissionRecord } from './permissionRecord';
import { fileEffortRecord } from './effortRecord';
import { configureAgyChoices } from './host/agy/choices';
import { configureGrokChoices } from './host/grok/choices';
import { loadSettings, saveSettings } from '../config';
import { SessionRestorer } from './restore';
import { sharedRestoreSessions } from './sharedListing';
import { AttentionLedger } from './attentionLedger';
import type { InboxUncovered } from '@shared/agent/inbox';
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { inboxCoverageOf } from './inboxCoverage';
import { isHomeScopeId, parseTerminalScopeId } from '@shared/hostProject/scope';
import type { RemoteWindowAddress } from '../store/windows';
import type { PaneRef } from './brokerManager';
import { ClaudeSdkInstaller } from './claudeSdk/installer';
import { fileSdkConsent } from './claudeSdk/consent';
import { confirmSdkDownloadDialog } from './claudeSdk/dialog';
import { loadsSdkFromProfile, sdkFromProfileOnly } from './claudeSdk/loader';
import type { ClaudeSdkState } from '@shared/agent/claudeSdk';

export { listHarnessSessions, localSessionAction, probeHarnesses } from './harnessInfo';

/** The app profile's identity: the helper scopes every session to it, so a restart finds its own. */
const profile = (): string => profileHash(resolve(app.getPath('userData')));
// agy's model and thinking picks, set again after a load (agy forgets them in a new process); the app's memory only.
configureAgyChoices(() => join(app.getPath('userData'), 'agy-session-choices.json'));
configureGrokChoices(() => join(app.getPath('userData'), 'grok-session-choices.json'));

/**
 * Anthropic's Claude Agent SDK is not shipped: the packaged app downloads it, after the user agreed in main's dialog,
 * into its own profile (`userData/sdk/<version>`) and loads only that copy. `npm run dev` and the tests use the
 * devDependency in `node_modules`; `COCKPIT_CLAUDE_SDK_FROM_PROFILE=1` makes a development run use the profile's
 * install as the packaged app does (docs/BUILD.md "Claude Agent SDK").
 */
// Read at each use, never at module load (Electron's `app` is not there in the tests that import this module).
const sdkFromProfile = (): boolean => loadsSdkFromProfile(app.isPackaged, process.env);
export const claudeSdkInstaller = new ClaudeSdkInstaller({
  root: () => join(app.getPath('userData'), 'sdk'),
  consent: fileSdkConsent(() => join(app.getPath('userData'), 'claude-sdk-consent.json')),
  // Electron's network stack: the system's proxy settings apply as for the app's windows.
  fetch: (url, init) => net.fetch(url, init),
  ask: confirmSdkDownloadDialog,
  info: (message) => logger.info(message, 'agent'),
  warn: (message) => logger.warn(message, 'agent'),
});
sdkFromProfileOnly(claudeSdkInstaller, sdkFromProfile);

/** What the agent IPC knows of the SDK; always installed in development. */
export const claudeSdkIpc: { state(): ClaudeSdkState; install(): Promise<ClaudeSdkState> } = {
  state: () => (sdkFromProfile() ? claudeSdkInstaller.state() : { status: 'installed' }),
  install: async () => {
    if (!sdkFromProfile()) return { status: 'installed' };
    await claudeSdkInstaller.ensure('install').catch(() => undefined);
    return claudeSdkInstaller.state();
  },
};

const helper = (): string => {
  const found = localHelperPath(helperDistDir());
  if (!found.ok) throw new Error(`the helper binary is not available: ${found.detail}`);
  return found.path;
};

/** The helper's environment, which it hands to the harness: the app's, scrubbed of the terminal and any outer session. */
const environment = (callbackVars?: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  scrubHostEnv(env);
  if (callbackVars) Object.assign(env, callbackVars);
  return env;
};

const localClient = (env?: NodeJS.ProcessEnv, assertCurrent?: () => void): BrokerClient =>
  new BrokerClient(new LocalBrokerSpawn(helper(), env ?? environment()), profile(), undefined, undefined, assertCurrent);

/** A project's presence on a host other than its folder's is not connected: nothing is asked or started there. */
export const NOT_CONNECTED_THERE = 'the project is not connected to that host';

/**
 * The session a project reaches a host through (docs/ARCHITECTURE.md "Agents on any host"): the project's own on
 * its folder's host (`hostId` absent, or that host), else its presence on `hostId`. Null when the project has no
 * folder to tell the two apart by. The id is main's session key only: never stored, never sent to a helper.
 */
const presenceIdOf = (projectId: string, hostId?: string): string | null =>
  hostId === undefined ? projectId : sessionManager.scopeIdOf(projectId, hostId);

/** Whether `hostId` (absent: yes) is the project folder's own host. */
const onProjectHost = (projectId: string, hostId?: string): boolean => {
  const id = presenceIdOf(projectId, hostId);
  return id !== null && isHomeScopeId(id);
};

/** The live provider of the project's presence on a host; undefined when it has none now. */
const presenceProvider = (projectId: string, hostId?: string) => {
  const id = presenceIdOf(projectId, hostId);
  return id === null ? undefined : sessionManager.get(id);
};

/** Whether the project's presence on a host (absent: its folder's) is connected now. */
export const agentPresenceConnected = (projectId: string, hostId?: string): boolean => {
  const id = presenceIdOf(projectId, hostId);
  return id !== null && sessionManager.statusOf(id)?.state === 'connected';
};

/** The connected remote provider of a project's presence on a host, or null for one on this computer. */
const remoteProvider = (projectId: string, hostId?: string): RemoteProvider | null => {
  const provider = presenceProvider(projectId, hostId);
  return provider instanceof RemoteProvider ? provider : null;
};

/**
 * A presence on another host than the project folder's must be live: with none, nothing may fall back to this
 * computer's helper, consent record or files (a call meant for host-b would act here).
 */
const requirePresence = (projectId: string, hostId?: string): void => {
  if (onProjectHost(projectId, hostId)) return;
  if (!presenceProvider(projectId, hostId)) throw new Error(NOT_CONNECTED_THERE);
};

/**
 * The helper that owns a presence's sessions: this machine's for a presence on this computer, the host's own (over
 * that presence's SSH connection) for a remote one. The same commands either way (H13).
 */
const client = (projectId: string, hostId?: string, env?: NodeJS.ProcessEnv): BrokerClient => {
  requirePresence(projectId, hostId);
  const remote = remoteProvider(projectId, hostId);
  const assertCurrent = scopedPresenceGuard(projectId, hostId);
  if (!remote) return localClient(env, assertCurrent);
  const spawn = remote.agentBrokerSpawn();
  if (!spawn) throw new Error(onProjectHost(projectId, hostId) ? 'the project is not connected' : NOT_CONNECTED_THERE);
  return new BrokerClient(spawn, profile(), undefined, undefined, assertCurrent);
};

export async function previewAgentLaunchProfile(projectId: string, hostId?: string, override?: string) {
  if (!resolveLaunchProfileOn(getDb(), projectId, override)) return null;
  const resolvedHost = hostId ?? agentHostOf(projectId);
  const presence = launchProfileHost(projectId, resolvedHost);
  const binding = await bindLaunchProfile(presence, override);
  presence.assertCurrent();
  if (!binding) return null;
  const scoped = presence.helper.forLaunchProfile(binding, presence.assertCurrent);
  const [codex, claude, pi, grok, agy] = await Promise.allSettled([
    scoped.profileAccountStatus(), scoped.profileSubscriptionReady('claude'), scoped.profileSubscriptionReady('pi'),
    scoped.profileSubscriptionReady('grok'), scoped.profileSubscriptionReady('agy'),
  ]);
  presence.assertCurrent();
  if (presence.select(override)?.generation !== binding.generation) throw new Error(LAUNCH_PROFILE_CHANGED);
  return {
    ...launchPreview(binding, resolvedHost),
    ...(codex.status === 'fulfilled' ? { codexAccountReady: codex.value.ready, codexHasChatGPT: codex.value.chatgpt } : {}),
    ...(claude.status === 'fulfilled' ? { claudeAccountReady: claude.value } : {}),
    ...(pi.status === 'fulfilled' ? { piAccountReady: pi.value } : {}),
    ...(grok.status === 'fulfilled' ? { grokAccountReady: grok.value } : {}),
    ...(agy.status === 'fulfilled' ? { agyAccountReady: agy.value } : {}),
  };
}

function launchPreview(binding: LaunchProfileBinding, hostId: string): LaunchProfilePreview {
  return {
    hostId,
    key: binding.key,
    generation: binding.generation,
    namespace: launchProfileBrokerNamespace(profile(), binding.home, binding.identity),
  };
}

export async function resolveAgentLaunch(
  projectId: string, hostId: string | undefined, harness: HarnessId, selection?: LaunchProfileSelection,
): Promise<ResolvedAgentLaunch> {
  const override = selection?.override;
  const selected = () => resolveLaunchProfileOn(getDb(), projectId, override);
  const entry = selected();
  const resolvedHost = hostId ?? agentHostOf(projectId);
  const expected = selection?.expected;
  const changed = () => new Error(LAUNCH_PROFILE_CHANGED);
  const checkSelection = (): void => {
    const current = selected();
    if (current?.key !== entry?.key || current?.generation !== entry?.generation || (hostId ?? agentHostOf(projectId)) !== resolvedHost) throw changed();
  };
  if (!entry) {
    if (expected) throw changed();
    return { revalidate: checkSelection };
  }
  if (!expected || expected.hostId !== resolvedHost || expected.key !== entry.key || expected.generation !== entry.generation) throw changed();
  if (!supportsNamedLaunchProfile(harness)) throw new Error('This harness does not yet support named launch profiles.');
  const presence = launchProfileHost(projectId, resolvedHost);
  const locations = launchProfileLocations(presence.configured());
  const binding = await bindLaunchProfile(presence, override);
  if (!binding || launchPreview(binding, resolvedHost).namespace !== expected.namespace) throw changed();
  const scoped = presence.helper.forLaunchProfile(binding, presence.assertCurrent);
  const revalidate = (): void => {
    presence.assertCurrent();
    checkSelection();
    if (locations !== launchProfileLocations(presence.configured())) throw changed();
  };
  revalidate();
  return {
    revalidate,
    named: namedLaunchReservation(projectId, resolvedHost, harness, binding, scoped, revalidate),
  };
}

function namedLaunchReservation(
  projectId: string, hostId: string, harness: HarnessId, binding: LaunchProfileBinding, scoped: BrokerClient, revalidate: () => void,
): NonNullable<ResolvedAgentLaunch['named']> {
  return {
    client: scoped,
    reserve: (ref, facts) => {
      revalidate();
      if (ref.projectId !== projectId || ref.hostId !== hostId || facts.harness !== harness) throw new Error('The launch profile belongs to a different host or project.');
      const record = { ...ref, binding, facts: { ...facts, sessionId: null } };
      insertNamedAgentWindowOn(getDb(), record);
      return async () => {
        try {
          // A launch response can be lost after spawn. Keep the binding until we know there is no broker or tab.
          if ((await scoped.list()).some(({ id }) => id === ref.agentId)) return;
          if (!readNamedAgentWindowOn(getDb(), ref.agentId)?.facts.tab) deleteNamedAgentWindowOn(getDb(), record);
        } catch {
          logger.warn('A named launch reservation could not be cleared', 'agent');
        }
      };
    },
  };
}

/** A named window can only be restored through its saved project and host. */
export async function namedAgentWindowRestoreContext(projectId: string, agentId: string, hostId: string) {
  const presence = launchProfileHost(projectId, hostId);
  const locations = launchProfileLocations(presence.configured());
  const read = () => readNamedAgentWindowOn(getDb(), agentId);
  const { binding } = await recheckNamedWindow(presence, read, projectId, hostId);
  const revalidate = () => {
    presence.assertCurrent();
    if (locations !== launchProfileLocations(presence.configured())) throw new Error('The configured profile homes changed. Try opening the window again.');
    if (presence.select(binding.key)?.generation !== binding.generation) throw new Error('The saved launch profile has been replaced');
    return requireNamedWindow(read(), projectId, hostId, binding);
  };
  return { record: revalidate(), client: presence.helper.forLaunchProfile(binding, presence.assertCurrent), revalidate };
}

function scopedPresenceGuard(projectId: string, hostId?: string): () => void {
  const provider = presenceProvider(projectId, hostId);
  const scope = provider instanceof RemoteProvider ? provider.agentListScope() : null;
  return () => {
    if (
      !provider || presenceProvider(projectId, hostId) !== provider || !agentPresenceConnected(projectId, hostId) ||
      (provider instanceof RemoteProvider && provider.agentListScope() !== scope)
    ) {
      throw new Error(NOT_CONNECTED_THERE);
    }
  };
}

function launchProfileHost(projectId: string, hostId?: string) {
  const assertCurrent = scopedPresenceGuard(projectId, hostId);
  assertCurrent();
  return {
    helper: client(projectId, hostId),
    select: (key?: string) => resolveLaunchProfileOn(getDb(), projectId, key),
    configured: () => readLaunchProfilesOn(getDb()).profiles,
    assertCurrent,
  };
}

/**
 * Where a presence's directories live, for the consent record: this machine, or its host (`remote:` and the typed
 * address of THAT host, so an approval never counts on another host or on this computer).
 */
export const consentScopeOf = (projectId: string, hostId?: string): ConsentScope => {
  requirePresence(projectId, hostId);
  const remote = remoteProvider(projectId, hostId);
  if (!remote) return LOCAL_SCOPE;
  return remoteScopeOf(remote);
};

const remoteScopeOf = (remote: RemoteProvider): ConsentScope => ({
  prefix: `${REMOTE_PREFIX}${remote.agentHostKey()}:`,
  resolve: (dir) => remote.resolveAgentDirectory(dir),
});

/**
 * Where each project's agent sessions run: its home host (a project attaches only its home). The host id is
 * the Hosts dialog's (the shared SSH pool key's record).
 */
const homeOf = projectHomes({
  connectionOf: (projectId) => getProject(projectId)?.connection ?? null,
  hostIdOf: (spec) => {
    const identity = hostLinkKey(spec);
    const record = ensureHostRecords([identity]).find((r) => r.identityKey === identity);
    if (!record) throw new Error('the host record was not created');
    return record.id;
  },
});

/** The agent windows of every project, as records (`agent_cockpit_windows`): the membership of the agent tabs. */
export const agentWindows: WindowRegistry = new WindowRegistry({
  db: getDb,
  // The tab memory is read (imported, reconciled) before the first listing, so no remembered tab is missing.
  ready: () => sessionFacts.open(),
  warn: (message) => logger.warn(message, 'agent'),
});

/**
 * The resume facts of this profile's agents, and with them the memory of each project's agent tabs, by host
 * (`agent-windows.json`): kept across an app restart, a helper loss and a broker that ended idle. Imported once from
 * the older builds' `agent-pane-resume.json`, which stays their mirror of every home-host tab (never of one on another
 * host). Nothing is dropped for a project that no longer exists: its tabs are held.
 */
const sessionFacts = agentWindowFacts({
  path: () => join(app.getPath('userData'), 'agent-windows.json'),
  legacyPath: () => join(app.getPath('userData'), 'agent-pane-resume.json'),
  profileHash: profile,
  homeOf,
  presenceOf: (projectId, hostId) => presencePlace(projectId, hostId),
  windows: agentWindows,
  mirrorMark: {
    get: () => getModelMetaOn(getDb(), MODEL_META_KEYS.agentResumeMirror),
    set: (hash) => setModelMetaOn(getDb(), MODEL_META_KEYS.agentResumeMirror, hash),
  },
  warn: (message) => logger.warn(message, 'agent'),
});

const warnNamedFacts = (message: string): void => logger.warn(message, 'agent');
const windowFactsChanged = (projectId: string): void => agentWindows.announce(projectId);
const homeResumeFacts = withNamedAgentWindows(getDb, (projectId) => homeOf(projectId)?.hostId, sessionFacts, windowFactsChanged, warnNamedFacts);
const resumeFactsOn = (hostId: string) => withNamedAgentWindows(getDb, () => hostId, sessionFacts.on(hostId), windowFactsChanged, warnNamedFacts);

export function namedAgentWindowInfos(projectId: string): AgentWindowInfo[] {
  return listNamedAgentWindowsOn(getDb(), projectId, warnNamedFacts)
    .filter(({ facts }) => facts.tab && !facts.closed)
    .map(({ agentId, hostId, facts, binding }) => ({
      id: agentId, projectId, kind: 'agent', hostId, directory: facts.cwd, harness: facts.harness, title: facts.title ?? null,
      launchProfile: binding.key,
    }));
}

export function isNamedAgentWindow(agentId: string): boolean {
  return readNamedAgentWindowOn(getDb(), agentId) !== null;
}

export function assertOrdinaryTerminalSwitch(projectId: string, agentId: string): void {
  if (isNamedAgentWindow(agentId)) throw new Error('This launch profile is available in its native agent window.');
  if (resolveLaunchProfileOn(getDb(), projectId)) throw new Error('View switching is unavailable while this project uses a named launch profile.');
}

export async function ordinaryAgentReplacement(
  projectId: string, hostId: string | undefined, agentId: string, paneId: string, harness: HarnessId, cwd: string, resume?: string,
): Promise<ResolvedAgentLaunch> {
  await agentPanes.reconcile(projectId);
  const revalidate = (): void => {
    const old = sessionFacts.entry(projectId, agentId);
    const source = agentManager.snapshot({ projectId, agentId });
    if (hostId !== undefined || isNamedAgentWindow(agentId) || !old || sessionFacts.isClosed(projectId, agentId) ||
      !agentPanes.isEndedPlacement(projectId, agentId, paneId) || agentRestorer.restoring({ projectId, agentId }) ||
      source?.link === 'attached' || source?.link === 'connecting' ||
      old.harness !== harness || old.cwd !== cwd || (resume !== undefined && old.sessionId !== resume)) {
      throw new Error('The original agent pane is unavailable for replacement.');
    }
  };
  revalidate();
  return { revalidate, replaceAgentId: agentId };
}

let listedHostName: (hostId: string) => string | null = () => null;
/** Install the Hosts list's name of a host (the IPC layer owns the hosts service), for a refusal that names it. */
export const setAgentHostNames = (nameOf: (hostId: string) => string | null): void => {
  listedHostName = nameOf;
};

let listedHostAddress: (hostId: string) => RemoteWindowAddress | null = () => null;
/** Install the Hosts list's address of a host (the IPC layer owns the hosts service); null for one it does not list. */
export const setAgentHostAddresses = (addressOf: (hostId: string) => RemoteWindowAddress | null): void => {
  listedHostAddress = addressOf;
};

/**
 * A project's presence on a host other than its folder's, for the tab memory: the host and the typed address its
 * entries and records are written under. The address the live presence was built with, else the Hosts list's; null
 * for a host neither knows (nothing is read or written for it).
 */
function presencePlace(projectId: string, hostId: string): { hostId: string; conn: RemoteWindowAddress | null } | null {
  if (hostId === LOCAL_HOST_ID) return { hostId, conn: null };
  const id = presenceIdOf(projectId, hostId);
  const spec = id === null ? undefined : sessionManager.attachmentSpec(id);
  if (spec?.kind === 'remote') return { hostId, conn: typedAddress(spec) };
  const listed = listedHostAddress(hostId);
  return listed ? { hostId, conn: listed } : null;
}

/** Move an agent's tab memory to another project on the same host (`windows:move`). */
export const moveAgentTab = (fromProjectId: string, toProjectId: string, agentId: string, hostId: string): boolean =>
  sessionFacts.moveTab(fromProjectId, toProjectId, agentId, hostId);
export const forgetOrphanAgentTab = (projectId: string, agentId: string, hostId: string): boolean =>
  sessionFacts.forgetOrphanTab(projectId, agentId, hostId);

/** Every remembered, not closed agent session of this profile (the resume list's archive/delete gate). */
export const agentHeldSessions = (): Array<{ harness: string; sessionId: string; agentId: string }> => sessionFacts.heldSessions();
export { terminalCaveats as agentTerminalCaveats, terminalHeldSessions as agentTerminalSessions } from './terminalHolds';

/** The remote provider of a presence on another computer; throws rather than answer from this computer. */
const hostWindows = (projectId: string, hostId?: string): RemoteProvider => {
  const remote = remoteProvider(projectId, hostId);
  if (!remote) throw new Error(NOT_CONNECTED_THERE);
  return remote;
};

/** The harness windows of the running daemon on a remote session's host (the gates add them to this computer's). */
export const agentHostTerminalSessions = async (
  projectId: string,
  hostId?: string,
): Promise<Array<{ harness: string; sessionId: string }>> => hostWindows(projectId, hostId).harnessWindowSessions();

/** Whether that host's daemon is stopped with its store kept (the delete dialog says so). */
export const agentHostMuxStopped = async (projectId: string, hostId?: string): Promise<boolean> =>
  hostWindows(projectId, hostId).harnessWindowsStopped();

/** The host main's own window record of an agent names; undefined when it has none (or it cannot be read now). */
const recordedHostOf = (agentId: string): string | undefined => {
  try {
    return readNamedAgentWindowOn(getDb(), agentId)?.hostId ?? agentWindows.get(agentId)?.hostId;
  } catch (err) {
    logger.warn(`agent window record not read: ${err instanceof Error ? err.message : String(err)}`, 'agent');
    return undefined;
  }
};

/** A named window keeps its original conversation namespace even if the registry changed. */
function windowLaunchNamespace(ref: { projectId: string; agentId: string; hostId?: string }): string | undefined {
  const record = readNamedAgentWindowOn(getDb(), ref.agentId);
  if (!record) return undefined;
  if (record.projectId !== ref.projectId || record.hostId !== (ref.hostId ?? homeOf(ref.projectId)?.hostId)) {
    throw new Error('Named agent window is unavailable on this host');
  }
  const { home, identity } = record.binding;
  return launchProfileBrokerNamespace(profile(), home, identity);
}

export async function namedAgentRewindHolds(ref: { projectId: string; agentId: string; hostId?: string }) {
  const record = readNamedAgentWindowOn(getDb(), ref.agentId);
  if (!record) return undefined;
  const hostId = ref.hostId ?? homeOf(ref.projectId)?.hostId;
  if (!hostId) throw new Error('Named agent window is unavailable on this host');
  const { record: window, client, revalidate } = await namedAgentWindowRestoreContext(ref.projectId, ref.agentId, hostId);
  return {
    namespace: client.namespace,
    remembered: () => heldNamedAgentSessionsOn(getDb(), window),
    revalidate,
  };
}

/**
 * The host an agent runs on: the host main's window record of that agent id names (written by main when the session
 * started; never a renderer value), else the project folder's host. The key of every session the manager holds.
 */
export const agentHostOf = (projectId: string, agentId?: string): string =>
  (agentId !== undefined ? recordedHostOf(agentId) : undefined) ?? homeOf(projectId)?.hostId ?? `no-home ${projectId}`;

/**
 * The host of an agent address as the restorer and the pane placement key it: undefined on the project folder's own
 * host; else the host named, or (none named) the host main's record of the agent names.
 */
const presenceHostOf = (projectId: string, hostId: string | undefined, agentId?: string): string | undefined => {
  const host = hostId ?? (agentId !== undefined ? recordedHostOf(agentId) : undefined);
  if (host === undefined) return undefined;
  let home: string | undefined;
  try {
    home = homeOf(projectId)?.hostId;
  } catch (err) {
    // Not readable now: the host stays the one named (never taken for the project folder's by default).
    logger.warn(`project folder host not read: ${err instanceof Error ? err.message : String(err)}`, 'agent');
  }
  return host === home ? undefined : host;
};

/** The host of a pane address when it is not the project folder's; undefined there. */
export const agentAwayHost = (ref: PaneRef): string | undefined => presenceHostOf(ref.projectId, ref.hostId, ref.agentId);

/**
 * The helper listings of restore passes (step 3b): one remote host's projects are all served by the host's one
 * helper, and every presence on this computer by this machine's, so passes of one scope that ask together share one
 * `agent-list`.
 */
const restoreSessions = sharedRestoreSessions({
  scope: (projectId: string, hostId?: string) => remoteProvider(projectId, hostId)?.agentListScope() ?? 'local',
  list: (projectId: string, hostId?: string) => client(projectId, hostId).list(),
  listed: (projectId, listing, hostId) => agentManager.listed(projectId, listing, hostId),
});

/** Starts a project's remembered agent sessions again on its connect; the manager's memory of the tabs. */
export const agentRestorer: SessionRestorer = new SessionRestorer({
  store: homeResumeFacts,
  storeOn: resumeFactsOn,
  presenceHost: presenceHostOf,
  namespaceOf: windowLaunchNamespace,
  sessions: restoreSessions,
  // Consent is enforced here as for a restart from the tab: an unapproved directory starts nothing. The approval
  // asked is the one of the host the session runs on.
  revive: (ref, kept) =>
    agentManager.revive(ref, kept, (harness, root) =>
      consentedRoot({ load: loadSettings, save: saveSettings }, harness, root, consentScopeOf(ref.projectId, agentAwayHost(ref))),
    ),
  attach: (ref) => agentManager.attach(ref),
  recheck: (ref) => agentManager.recheck(ref),
  // A pane reported live while its session was being started again is reported as it is now (and a session started
  // again that has no pane gets one), as a connect's reconcile does. Panes are of the project folder's host only.
  passSettled: (projectId, hostId) => {
    if (hostId !== undefined) return;
    if (sessionManager.statusOf(projectId)?.state === 'connected') void agentPanes.reconcile(projectId).catch(() => undefined);
  },
  isConnected: (projectId, hostId) => agentPresenceConnected(projectId, hostId),
  // A remembered session that could not be started again is a problem in the attention inbox.
  onStartFailed: (ref, reason) => attentionLedger.startFailed(ref, reason),
  warn: (message) => logger.warn(message, 'agent'),
});

/** The one attach-client owner for harness panels in main (experimental). */
export const agentManager: BrokerAgentManager = new BrokerAgentManager({
  profileHash: profile,
  hostOf: agentHostOf,
  windows: agentWindows,
  client: (projectId, hostId) => client(projectId, hostId),
  namedListings: async (projectId, hostId) => {
    const rows = listNamedAgentWindowsOn(getDb(), projectId, warnNamedFacts).filter((row) => row.hostId === hostId && !row.facts.closed);
    if (rows.length === 0) return [];
    const presence = launchProfileHost(projectId, hostId);
    const clients = rows.map(({ binding }) => presence.helper.forLaunchProfile(binding, presence.assertCurrent));
    const byNamespace = new Map(clients.map((scoped) => [scoped.namespace, scoped]));
    const listed = await Promise.allSettled([...byNamespace.values()].map((scoped) => scoped.list()));
    presence.assertCurrent();
    return listed.flatMap((result) => {
      if (result.status === 'fulfilled') return result.value;
      logger.warn('A named broker namespace could not be listed', 'agent');
      return [];
    });
  },
  scopeClient: (ref, base) => {
    const record = readNamedAgentWindowOn(getDb(), ref.agentId);
    if (!record) return base;
    const saved = requireNamedWindow(record, ref.projectId, ref.hostId);
    const presence = launchProfileHost(ref.projectId, ref.hostId);
    return base.forLaunchProfile(saved.binding, presence.assertCurrent);
  },
  verifyScopedWindow: async (ref) => (await namedAgentWindowRestoreContext(ref.projectId, ref.agentId, ref.hostId)).revalidate,
  namespaceOf: windowLaunchNamespace,
  forkLaunchSelection: async (ref) => {
    const { record, client: scoped, revalidate } = await namedAgentWindowRestoreContext(ref.projectId, ref.agentId, ref.hostId);
    return {
      revalidate,
      named: namedLaunchReservation(ref.projectId, ref.hostId, record.facts.harness, record.binding, scoped, revalidate),
    };
  },
  namedOwner: (hostId, broker) => {
    const record = readNamedAgentWindowOn(getDb(), broker.id);
    if (!record && !broker.launchProfile) return undefined;
    return (
      record && broker.launchProfile && !record.facts.closed && record.hostId === hostId &&
      record.projectId === broker.projectId && record.facts.harness === broker.harness &&
      record.binding.home === broker.launchProfile.home && record.binding.identity === broker.launchProfile.identity
    ) ? record.projectId : null;
  },
  isDirectory: async (projectId, root, hostId) => {
    requirePresence(projectId, hostId);
    const remote = remoteProvider(projectId, hostId);
    return remote ? (await remote.resolveAgentDirectory(root)) !== null : statSync(root, { throwIfNoEntry: false })?.isDirectory() === true;
  },
  startClient: async (projectId, hostId) => {
    // A remote helper hands the harness the user's login environment on its own host.
    if (remoteProvider(projectId, hostId)) return client(projectId, hostId);
    // A presence on this computer of a project whose folder is elsewhere: the terminal callback is the project
    // folder's host's only, so the harness gets the app's scrubbed environment and no callback variables.
    if (!onProjectHost(projectId, hostId)) return client(projectId, hostId);
    // The project's listener must be bound before its variables are read, or the harness
    // (for life) would start without them.
    await sessionManager.callbackReady(projectId);
    const callback = resolveCallbackEnvironment(localCallbackEnvironment(projectId), `agent session project=${projectId}`);
    return client(projectId, hostId, environment(callback?.vars));
  },
  adapter: adapterFor,
  claudeSdk: {
    ready: () => !sdkFromProfile() || claudeSdkInstaller.isInstalled(),
    ensure: async (how: 'start' | 'background') => (sdkFromProfile() ? claudeSdkInstaller.ensure(how) : undefined),
  },
  // Read at each start: a changed default applies to the next session, never to a running one.
  permissions: () => loadSettings().agentPermissions,
  permissionRecord: filePermissionRecord(() => join(app.getPath('userData'), 'agent-permissions.json')),
  // By harness session (it outlives the tab): what a resume of an earlier Claude or Codex conversation starts with.
  sessionPermissionRecord: filePermissionRecord(() => join(app.getPath('userData'), 'agent-session-permissions.json'), {
    limit: SESSION_RECORD_LIMIT,
  }),
  // By agent id: the effort a Claude or Codex session took, set again when that agent id starts again.
  effortRecord: fileEffortRecord(() => join(app.getPath('userData'), 'agent-efforts.json')),
  memory: agentRestorer,
  // Read at each start: a changed idle period applies to the next broker, never to a running one.
  idleMinutes: () => loadSettings().agentIdleMinutes,
  // The attention inbox learns of main's own stops and of the helper's verdict that a session ended.
  ends: {
    expectEnd: (ref) => attentionLedger.expectEnd(ref),
    cancelExpectEnd: (ref) => attentionLedger.cancelExpectEnd(ref),
    ended: (ref, why) => attentionLedger.sessionEnded(ref, why),
  },
  hostName: (hostId) => listedHostName(hostId),
  // One writer per grok session, both ways: the terminal panes that hold one where this presence's grok would run
  // (this computer's daemon and, for a presence on another computer, that host's), and the opens starting now.
  grokTerminals: async (projectId, hostId) => {
    const starting = grokTerminalStarting().map((sessionId) => ({ harness: 'grok', sessionId }));
    const remote = remoteProvider(projectId, hostId);
    return [...starting, ...(await terminalHeldSessions()), ...(remote ? await remote.harnessWindowSessions() : [])];
  },
  warn: (message) => logger.warn(message, 'agent'),
});

/**
 * The tool level of a Pi session's terminal view (`harnessTerminal.ts`): the record of the agent tab that runs that
 * session, read-only when it cannot be read, the default (full) when no tab of the project holds the session.
 */
export const piLevelFor =
  (projectId: string, hostId?: string) =>
  (sessionId: string | undefined): PiToolAccess => {
    if (!sessionId) return DEFAULT_PI_TOOL_ACCESS;
    // More than one remembered tab can name a session (a stale entry): the strictest of their records wins.
    let level: PiToolAccess = DEFAULT_PI_TOOL_ACCESS;
    // The tabs of the host the terminal window runs on: the project's own, or its presence's on another host.
    const away = presenceHostOf(projectId, hostId);
    const facts = away === undefined ? sessionFacts : sessionFacts.on(away);
    for (const agentId of facts.agents(projectId)) {
      const f = facts.get(projectId, agentId);
      if (f?.harness !== 'pi' || f.sessionId !== sessionId) continue;
      const recorded = agentManager.piPermissions(agentId).permissions.toolAccess ?? PI_FALLBACK_TOOL_ACCESS;
      if (recorded === PI_FALLBACK_TOOL_ACCESS) return recorded;
      level = recorded;
    }
    return level;
  };

/** The helper of exactly this remote provider's host: never looked up again, so never this computer's. */
const remoteHelper = (remote: RemoteProvider): BrokerClient => {
  const spawn = remote.agentBrokerSpawn();
  if (!spawn) throw new Error(`the project is not connected to ${remote.agentHostKey()}`);
  return new BrokerClient(spawn, profile());
};

/**
 * `harness` on a remote provider's host: its absolute path by that host's executable rule, and that host's login PATH
 * when the helper sends a usable one. Rejects with why when it
 * is not found there, cannot be launched, or cannot be asked (a helper older than `agent-which` included).
 */
const hostExe = async (remote: RemoteProvider, hostName: string, harness: HarnessId): Promise<HarnessExe> => {
  let found: { exe: string; envPath?: unknown; legacyCursorAgent?: true } | null;
  try {
    found = await remoteHelper(remote).which(harness);
  } catch (err) {
    throw new Error(`could not resolve ${harness} on ${hostName}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (found === null) throw new Error(`${harness} was not found on ${hostName}`);
  const { exe } = found;
  if (!isLaunchableExe(exe)) throw new Error(unusableExe(harness));
  const path = cleanHostPath(found.envPath);
  // Only grok's answer can name the older Cursor agent: it runs in a terminal tab only, with its own argv.
  const legacy = harness === 'grok' && found.legacyCursorAgent === true ? { legacyCursorAgent: true as const } : {};
  return path === undefined ? { exe, ...legacy } : { exe, path, ...legacy };
};

/** The name of a remote provider's host (`hostId` absent: the project folder's), for messages. */
const remoteHostName = (projectId: string, hostId: string | undefined, remote: RemoteProvider): string =>
  listedHostName(hostId ?? homeOf(projectId)?.hostId ?? '') ?? remote.agentHostKey();

/**
 * What a harness terminal window of `provider` is checked with when it runs on a remote host (`guardHarnessSpec`):
 * that host's approvals and executables. Undefined for a provider on this computer. `hostId`: the presence's, absent
 * on the project folder's host.
 */
export const harnessHostFor = (projectId: string, hostId: string | undefined, provider: unknown): HarnessHost | undefined => {
  if (!(provider instanceof RemoteProvider)) return undefined;
  return {
    scope: remoteScopeOf(provider),
    findExe: (harness) => hostExe(provider, remoteHostName(projectId, hostId, provider), harness),
  };
};

/**
 * What a grok terminal open of the project's presence on a host is checked with (`guardHarnessSpec`). For a remote
 * `provider` every read is that host's: its executable, its daemon's windows, its helper's brokers and list.
 */
export const grokOpenDeps = (projectId: string, hostId: string | undefined, provider: unknown): GrokOpenDeps => {
  if (provider instanceof RemoteProvider) {
    return {
      findExe: () => hostExe(provider, remoteHostName(projectId, hostId, provider), 'grok'),
      newId: () => randomUUID(),
      terminals: () => provider.harnessWindowSessions(),
      brokers: async () =>
        (await remoteHelper(provider).list()).map((b) => ({ harness: b.harness, sessionId: b.sessionId || null })),
      listSessions: (cwd) => remoteHelper(provider).threads('grok', cwd),
      remembered: () => sessionFacts.heldSessions(),
      starting: (id) => agentManager.resumeStarting('grok', id),
    };
  }
  return {
    findExe: () => findGrokExe(),
    newId: () => randomUUID(),
    terminals: () => terminalHeldSessions(),
    brokers: () => agentManager.brokerSessions(projectId, hostId),
    listSessions: (cwd) => agentManager.hostSessions(projectId, 'grok', cwd, undefined, hostId),
    remembered: () => sessionFacts.heldSessions(),
    starting: (id) => agentManager.resumeStarting('grok', id),
  };
};

/** How long the dialog's availability waits for a host to resolve grok. */
const HOST_AVAILABILITY_TIMEOUT_MS = 20_000;

/** Whether grok is on the host of a remote presence (`agent-which`, nothing run). Never rejects. */
export const agentHostGrokAvailability = async (projectId: string, hostId?: string): Promise<HarnessAvailability> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const remote = remoteProvider(projectId, hostId);
    if (!remote) throw new Error(NOT_CONNECTED_THERE);
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the availability check did not finish')), HOST_AVAILABILITY_TIMEOUT_MS);
      timer.unref?.();
    });
    const hostName = remoteHostName(projectId, hostId, remote);
    const found = await Promise.race([hostExe(remote, hostName, 'grok'), late]);
    return found.legacyCursorAgent ? { available: true, terminalOnly: cursorAgentTerminalOnly(hostName) } : { available: true };
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The live provider of the project's presence on a host (absent: its folder's host); throws when it has none now.
 * What every agent call of that presence is checked against first.
 */
export const agentPresenceProvider = (projectId: string, hostId?: string) => {
  const provider = presenceProvider(projectId, hostId);
  if (!provider) throw new Error(onProjectHost(projectId, hostId) ? `the project has no live session: ${projectId}` : NOT_CONNECTED_THERE);
  return provider;
};

/**
 * One presence's connection ended (disconnected, failed, evicted): the project's agent sessions on THAT host are
 * detached (their brokers keep running), their restore pass is forgotten so its next connect restores afresh, and
 * what they need is no longer known. The project's agents on its other hosts are not touched. Answers which of the
 * project's agents were on that presence (for what the caller keeps per agent).
 */
export function agentPresenceEnded(projectId: string, hostId?: string): (agentId: string) => boolean {
  // Which presence ended is what the caller says, and an agent's host is what main's record of it says. Neither is
  // compared with the project's home as stored NOW: a connection edit stores the new address before it closes the
  // sessions, and the agents of the home that was in force are still the ones recorded on the old host.
  let onIt: (agentId: string) => boolean;
  if (hostId !== undefined) {
    agentManager.detachProject(projectId, (host) => host === hostId);
    onIt = (agentId) => recordedHostOf(agentId) === hostId;
  } else {
    // The project folder's host: every session of the project but those on a host it is still present on.
    const elsewhere = new Set(sessionManager.attachmentsOf(projectId).map((id) => parseTerminalScopeId(id)?.hostId ?? ''));
    agentManager.detachProject(projectId, (host) => !elsewhere.has(host));
    onIt = (agentId) => {
      const host = recordedHostOf(agentId);
      return host === undefined || !elsewhere.has(host);
    };
  }
  agentRestorer.forgetProject(projectId, hostId);
  attentionLedger.dropNeeds(projectId, onIt);
  return onIt;
}

/** Whether the app window has keyboard focus; installed by the IPC layer, which owns the window. */
let windowFocused = (): boolean => false;
export const setAttentionWindowFocus = (focused: () => boolean): void => {
  windowFocused = focused;
};

/** The host ids of the project's agent windows (records), one per tab; none when they cannot be read now. */
const recordedAgentHosts = (projectId: string): string[] => {
  try {
    const ordinary = agentWindows.list(projectId).map((r) => r.hostId);
    const named = namedAgentWindowInfos(projectId).map(({ hostId }) => hostId);
    return [...new Set([...ordinary, ...named])];
  } catch (err) {
    logger.warn(`agent window records not read: ${err instanceof Error ? err.message : String(err)}`, 'agent');
    return [];
  }
};

/** A host other than the project folder's, by name: its live presence's address, else the Hosts list's; `local` here. */
const presenceHostName = (projectId: string, hostId: string): string => {
  if (hostId === LOCAL_HOST_ID) return 'local';
  const id = presenceIdOf(projectId, hostId);
  const spec = id === null ? undefined : sessionManager.attachmentSpec(id);
  if (spec?.kind === 'remote') return spec.host;
  return listedHostAddress(hostId)?.host ?? hostId;
};

/**
 * The presences whose agents the inbox cannot list: not connected, with agent windows (the app's records of its tabs)
 * recorded on that host. Each presence is read by its own status, not the project's (`inboxCoverageOf`). Where it
 * runs is the host name, or `local`.
 */
const inboxCoverage = (): InboxUncovered[] =>
  inboxCoverageOf({
    projects: () =>
      listProjects().map((p) => ({ id: p.id, label: p.label, folderHost: p.connection.kind === 'remote' ? p.connection.host : 'local' })),
    folderHostId: (projectId) => sessionManager.homeLocationOf(projectId)?.hostId ?? null,
    recordedHosts: recordedAgentHosts,
    stateOf: (projectId, hostId) => {
      const id = presenceIdOf(projectId, hostId);
      return id === null ? undefined : sessionManager.statusOf(id)?.state;
    },
    hostName: presenceHostName,
  });

/** The attention inbox's ledger over the per-session attention feed (main-only; nothing is persisted). */
export const attentionLedger = new AttentionLedger({
  isWindowFocused: () => windowFocused(),
  describe: (ref) => {
    const away = agentAwayHost(ref);
    const kept = (away === undefined ? homeResumeFacts : resumeFactsOn(away)).entry(ref.projectId, ref.agentId);
    return {
      harness: agentManager.snapshot(ref)?.harness ?? kept?.harness ?? null,
      name: kept?.title ?? null,
      // The host the agent's own record names, never the project's stored folder host.
      host: away === undefined ? null : presenceHostName(ref.projectId, away),
    };
  },
  coverage: inboxCoverage,
});

let publishPanes: (report: AgentPanesReport) => void = () => undefined;
/** Install the forwarder of `evt:agent-panes` (the IPC layer owns the window). */
export const setAgentPanesPublisher = (publish: (report: AgentPanesReport) => void): void => {
  publishPanes = publish;
};

/** Agent panes of local projects on the cockpit mux (placement is the daemon's; the manager owns the sessions). */
export const agentPanes = new MuxAgentPanes({
  profileHash: profile,
  mux: (projectId) => {
    const provider = sessionManager.get(projectId);
    return provider instanceof LocalProvider ? provider.muxAgentPanes() : null;
  },
  hosts: async (projectId) => (await agentManager.list(projectId)).filter(({ agentId }) => !readNamedAgentWindowOn(getDb(), agentId)),
  closeHost: (ref) => agentManager.close(ref),
  publish: (report) => publishPanes(report),
  // Kept across an app restart: an ended pane's resume path after the helper forgot the session.
  resume: sessionFacts,
  // An agent on another host than the project folder's is a tab only, remembered under its own host.
  awayFacts: (ref) => {
    const away = agentAwayHost(ref);
    if (readNamedAgentWindowOn(getDb(), ref.agentId)) return away === undefined ? homeResumeFacts : resumeFactsOn(away);
    return away === undefined ? null : sessionFacts.on(away);
  },
  restoring: (ref) => agentRestorer.restoring(ref),
  movedAway: (projectId, agentId) => {
    const r = agentWindows.get(agentId);
    return r !== null && r.projectId !== projectId;
  },
  warn: (message) => logger.warn(message, 'agent'),
});
