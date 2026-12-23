import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app } from 'electron';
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
import { adapterFor } from './host/adapters';
import { scrubHostEnv } from './hostEnv';
import { BrokerAgentManager } from './brokerManager';
import { MuxAgentPanes } from './muxPanes';
import { agentWindowFacts } from './agentWindowFacts';
import { projectHomes } from './agentHome';
import { WindowRegistry } from './windowRegistry';
import { getProject, listProjects } from '../store/projects';
import { ensureHostRecords } from '../store/hosts';
import { getDb } from '../store/sqlite';
import { MODEL_META_KEYS, getModelMetaOn, setModelMetaOn } from '../store/modelMeta';
import { hostLinkKey } from '../providers/remote/hostLink';
import { filePermissionRecord } from './permissionRecord';
import { configureAgyChoices } from './host/agy/choices';
import { loadSettings, saveSettings } from '../config';
import { SessionRestorer } from './restore';
import { sharedRestoreSessions } from './sharedListing';
import { AttentionLedger } from './attentionLedger';
import type { InboxUncovered } from '@shared/agent/inbox';

export { listHarnessSessions, localSessionAction, probeHarnesses } from './harnessInfo';

/** The app profile's identity: the helper scopes every session to it, so a restart finds its own. */
const profile = (): string => profileHash(resolve(app.getPath('userData')));
// agy's model and thinking picks, set again after a load (agy forgets them in a new process); the app's memory only.
configureAgyChoices(() => join(app.getPath('userData'), 'agy-session-choices.json'));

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

const localClient = (env?: NodeJS.ProcessEnv): BrokerClient =>
  new BrokerClient(new LocalBrokerSpawn(helper(), env ?? environment()), profile());

/** A connected remote project's provider, or null for a local one. */
const remoteProvider = (projectId: string): RemoteProvider | null => {
  const provider = sessionManager.get(projectId);
  return provider instanceof RemoteProvider ? provider : null;
};

/**
 * The helper that owns a project's sessions: this machine's for a local project, the host's own
 * (over the project's SSH connection) for a remote one. The same commands either way (H13).
 */
const client = (projectId: string, env?: NodeJS.ProcessEnv): BrokerClient => {
  const remote = remoteProvider(projectId);
  if (!remote) return localClient(env);
  const spawn = remote.agentBrokerSpawn();
  if (!spawn) throw new Error('the project is not connected');
  return new BrokerClient(spawn, profile());
};

/** Where a project's directories live, for the consent record: this machine, or its host. */
export const consentScopeOf = (projectId: string): ConsentScope => {
  const remote = remoteProvider(projectId);
  if (!remote) return LOCAL_SCOPE;
  return { prefix: `${REMOTE_PREFIX}${remote.agentHostKey()}:`, resolve: (dir) => remote.resolveAgentDirectory(dir) };
};

/**
 * Where each project's agent sessions run: its home host (P4.4: a project attaches only its home). The host id is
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
  windows: agentWindows,
  mirrorMark: {
    get: () => getModelMetaOn(getDb(), MODEL_META_KEYS.agentResumeMirror),
    set: (hash) => setModelMetaOn(getDb(), MODEL_META_KEYS.agentResumeMirror, hash),
  },
  warn: (message) => logger.warn(message, 'agent'),
});

/** Move an agent's tab memory to another project on the same host (step 4, P4.6: `windows:move`). */
export const moveAgentTab = (fromProjectId: string, toProjectId: string, agentId: string, hostId: string): boolean =>
  sessionFacts.moveTab(fromProjectId, toProjectId, agentId, hostId);
export const forgetOrphanAgentTab = (projectId: string, agentId: string, hostId: string): boolean =>
  sessionFacts.forgetOrphanTab(projectId, agentId, hostId);

/** Every remembered, not closed agent session of this profile (the resume list's archive/delete gate). */
export const agentHeldSessions = (): Array<{ harness: string; sessionId: string; agentId: string }> => sessionFacts.heldSessions();
export { terminalCaveats as agentTerminalCaveats, terminalHeldSessions as agentTerminalSessions } from './terminalHolds';

/** The host a project's agent sessions run on: the key of every session the manager holds. */
const agentHostOf = (projectId: string): string => homeOf(projectId)?.hostId ?? `no-home ${projectId}`;

/**
 * The helper listings of restore passes (step 3b): one remote host's projects are all served by the host's one
 * helper, and every local project by this machine's, so passes of one scope that ask together share one `agent-list`.
 */
const restoreSessions = sharedRestoreSessions({
  scope: (projectId: string) => remoteProvider(projectId)?.agentListScope() ?? 'local',
  list: (projectId: string) => client(projectId).list(),
  listed: (projectId, listing) => agentManager.listed(projectId, listing),
});

/** Starts a project's remembered agent sessions again on its connect; the manager's memory of the tabs. */
export const agentRestorer: SessionRestorer = new SessionRestorer({
  store: sessionFacts,
  sessions: restoreSessions,
  // Consent is enforced here as for a restart from the tab: an unapproved directory starts nothing.
  revive: (ref, kept) =>
    agentManager.revive(ref, kept, (harness, root) =>
      consentedRoot({ load: loadSettings, save: saveSettings }, harness, root, consentScopeOf(ref.projectId)),
    ),
  attach: (ref) => agentManager.attach(ref),
  recheck: (ref) => agentManager.recheck(ref),
  // A pane reported live while its session was being started again is reported as it is now (and a session started
  // again that has no pane gets one), as a connect's reconcile does.
  passSettled: (projectId) => {
    if (sessionManager.statusOf(projectId)?.state === 'connected') void agentPanes.reconcile(projectId).catch(() => undefined);
  },
  isConnected: (projectId) => sessionManager.statusOf(projectId)?.state === 'connected',
  // A remembered session that could not be started again is a problem in the attention inbox.
  onStartFailed: (ref, reason) => attentionLedger.startFailed(ref, reason),
  warn: (message) => logger.warn(message, 'agent'),
});

/** The one attach-client owner for harness panels in main (experimental). */
export const agentManager: BrokerAgentManager = new BrokerAgentManager({
  profileHash: profile,
  hostOf: agentHostOf,
  windows: agentWindows,
  client: (projectId) => client(projectId),
  isDirectory: async (projectId, root) => {
    const remote = remoteProvider(projectId);
    return remote ? (await remote.resolveAgentDirectory(root)) !== null : statSync(root, { throwIfNoEntry: false })?.isDirectory() === true;
  },
  startClient: async (projectId) => {
    // A remote helper hands the harness the user's login environment on its own host.
    if (remoteProvider(projectId)) return client(projectId);
    // The project's listener must be bound before its variables are read, or the harness
    // (for life) would start without them.
    await sessionManager.callbackReady(projectId);
    const callback = resolveCallbackEnvironment(localCallbackEnvironment(projectId), `agent session project=${projectId}`);
    return client(projectId, environment(callback?.vars));
  },
  adapter: adapterFor,
  // Read at each start: a changed default applies to the next session, never to a running one.
  permissions: () => loadSettings().agentPermissions,
  permissionRecord: filePermissionRecord(() => join(app.getPath('userData'), 'agent-permissions.json')),
  memory: agentRestorer,
  // Read at each start: a changed idle period applies to the next broker, never to a running one.
  idleMinutes: () => loadSettings().agentIdleMinutes,
  // The attention inbox learns of main's own stops and of the helper's verdict that a session ended.
  ends: {
    expectEnd: (ref) => attentionLedger.expectEnd(ref),
    cancelExpectEnd: (ref) => attentionLedger.cancelExpectEnd(ref),
    ended: (ref, why) => attentionLedger.sessionEnded(ref, why),
  },
  warn: (message) => logger.warn(message, 'agent'),
});

/**
 * The tool level of a Pi session's terminal view (`harnessTerminal.ts`): the record of the agent tab that runs that
 * session, read-only when it cannot be read, the default (full) when no tab of the project holds the session.
 */
export const piLevelFor =
  (projectId: string) =>
  (sessionId: string | undefined): PiToolAccess => {
    if (!sessionId) return DEFAULT_PI_TOOL_ACCESS;
    // More than one remembered tab can name a session (a stale entry): the strictest of their records wins.
    let level: PiToolAccess = DEFAULT_PI_TOOL_ACCESS;
    for (const agentId of sessionFacts.agents(projectId)) {
      const f = sessionFacts.get(projectId, agentId);
      if (f?.harness !== 'pi' || f.sessionId !== sessionId) continue;
      const recorded = agentManager.piPermissions(agentId).permissions.toolAccess ?? PI_FALLBACK_TOOL_ACCESS;
      if (recorded === PI_FALLBACK_TOOL_ACCESS) return recorded;
      level = recorded;
    }
    return level;
  };

/** Whether the app window has keyboard focus; installed by the IPC layer, which owns the window. */
let windowFocused = (): boolean => false;
export const setAttentionWindowFocus = (focused: () => boolean): void => {
  windowFocused = focused;
};

/** The project's agent windows (records); none when they cannot be read now. */
const recordedAgents = (projectId: string): number => {
  try {
    return agentWindows.list(projectId).length;
  } catch (err) {
    logger.warn(`agent window records not read: ${err instanceof Error ? err.message : String(err)}`, 'agent');
    return 0;
  }
};

/**
 * The projects whose agents the inbox cannot list: not connected, with agent windows (the app's records of its
 * tabs). Where it runs is the remote host name, or `local`.
 */
const inboxCoverage = (): InboxUncovered[] =>
  listProjects().flatMap((p) => {
    const state = sessionManager.statusOf(p.id)?.state ?? 'disconnected';
    if (state === 'connected') return [];
    const agents = recordedAgents(p.id);
    if (agents === 0) return [];
    const host = p.connection.kind === 'remote' ? p.connection.host : 'local';
    return [{ projectId: p.id, label: p.label, host, agents, state }];
  });

/** The attention inbox's ledger over the per-session attention feed (main-only; nothing is persisted). */
export const attentionLedger = new AttentionLedger({
  isWindowFocused: () => windowFocused(),
  describe: (ref) => {
    const kept = sessionFacts.entry(ref.projectId, ref.agentId);
    return { harness: agentManager.snapshot(ref)?.harness ?? kept?.harness ?? null, name: kept?.title ?? null };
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
  hosts: (projectId) => agentManager.list(projectId),
  closeHost: (ref) => agentManager.close(ref),
  publish: (report) => publishPanes(report),
  // Kept across an app restart: an ended pane's resume path after the helper forgot the session.
  resume: sessionFacts,
  restoring: (ref) => agentRestorer.restoring(ref),
  movedAway: (projectId, agentId) => {
    const r = agentWindows.get(agentId);
    return r !== null && r.projectId !== projectId;
  },
  warn: (message) => logger.warn(message, 'agent'),
});
