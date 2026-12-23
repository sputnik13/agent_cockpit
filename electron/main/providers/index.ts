/**
 * Provider subsystem bootstrap: builds the registry with the Local/Remote
 * factories and a SessionManager backed by the SQLite project store. main
 * imports `sessionManager` to drive project activation and IPC routing.
 */
import { app, BrowserWindow, dialog } from 'electron';
import type { CallbackEnvironmentSource } from '@shared/callback/env';
import { getProject, setActiveProjectId } from '../store/projects';
import { CallbackBroker } from '../callback/broker';
import { createLocalCliLinker } from '../callback/cliLink';
import { localCallbackEnvironmentSource } from '../callback/localEnvironment';
import { LocalProvider } from './local';
import { RemoteProvider } from './remote';
import { helperDistDir } from './remote/helper';
import { backendSwitchPrompt, type BackendSwitchInfo } from './remote/hostBackend';
import { HostConnectionManager } from './remote/hostConnection';
import { callbackHooksFor, ProviderRegistry } from './registry';
import { SessionManager } from './sessionManager';
import type { ConnectionSpec } from './types';
import { LocationManager } from '../locations/locationManager';
import { homeLocationOfSpec } from '../locations/hostIds';
import { diffCache, locationCacheId } from './diffCache';
import { defaultHomeLocation } from './sessionManager';

/** Native confirmation before a connect ends the other backend's panes on a host. */
async function confirmBackendSwitch(info: BackendSwitchInfo): Promise<boolean> {
  const { message, detail } = backendSwitchPrompt(info);
  const options = {
    type: 'warning' as const,
    buttons: ['Cancel', 'Stop and switch'],
    defaultId: 0,
    cancelId: 0,
    message,
    detail,
  };
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const res = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return res.response === 1;
}

/**
 * The connection owner of every remote host: N remote projects on one host share
 * ONE connection status, ONE helper and ONE dev-env ensure() (docs/ARCHITECTURE.md
 * "Connection State Machine").
 */
export const hostConnections = new HostConnectionManager();

function buildRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  // An attachment to another host (P4.5) gets no callback hooks at all (`callbackHooksFor`): nothing is bound,
  // injected or handled for it, local or remote.
  registry.register('local', (input) => {
    const { projectId, spec } = input;
    if (spec.kind !== 'local') throw new Error('expected local spec');
    return new LocalProvider(projectId, spec.rootPath, {
      ...callbackHooksFor(input, { callbackEnvironment: localCallbackEnvironment(projectId) }),
    });
  });
  registry.register('remote', (input) => {
    const { projectId, spec } = input;
    if (spec.kind !== 'remote') throw new Error('expected remote spec');
    return new RemoteProvider(projectId, spec, {
      // The host's helper serves this project's callback socket and forwards each
      // request here; the SAME decision function as the local listener, bound to
      // THIS project (never the ambiently active one).
      ...callbackHooksFor(input, { handleCallback: (request: unknown) => callbackBroker.handle(projectId, request) }),
      confirmBackendSwitch: confirmBackendSwitch,
      hosts: hostConnections,
    });
  });
  return registry;
}

export const providerRegistry = buildRegistry();

function loadSpec(projectId: string): ConnectionSpec | null {
  return getProject(projectId)?.connection ?? null;
}

// Annotated: the callback hooks below reach `callbackBroker`, whose deps reach
// `sessionManager`, so inference alone would be circular.
export const sessionManager: SessionManager = new SessionManager(providerRegistry, {
  loadSpec,
  persistActive: (projectId): void => setActiveProjectId(projectId),
  // A project's home location names its host as the Hosts dialog does (the host record's id), so a
  // location-addressed call from the renderer and the project's own hold key the same watch.
  homeLocation: (projectId, spec) => {
    try {
      return homeLocationOfSpec(spec);
    } catch {
      return defaultHomeLocation(projectId, spec); // never lose the watch to a store failure
    }
  },
  // One primary watch per live location; a released location's location-addressed diff bundles go with it.
  locations: new LocationManager({ onReleased: (location) => diffCache.evictProject(locationCacheId(location)) }),
  // A local session serves its terminal callback socket for exactly as long as
  // it is connected (the same lifecycle as its watch).
  callback: {
    start: (projectId) => callbackBroker.startLocalListener(projectId),
    stop: (projectId) => callbackBroker.stopListener(projectId),
  },
});

/** Main's side of the terminal callback socket. Reads session status and the
 *  provider through the SessionManager; never feeds the ConnectionMachine. */
export const callbackBroker = new CallbackBroker({
  statusOf: (projectId) => sessionManager.statusOf(projectId),
  providerOf: (projectId) => sessionManager.get(projectId),
  projectRootOf: (projectId) => {
    const spec = loadSpec(projectId);
    if (!spec) return null;
    return spec.kind === 'local' ? spec.rootPath : spec.remotePath;
  },
  userDataDir: () => app.getPath('userData'),
  // The local CLI is the helper's Go binary for this host, linked under userData.
  ensureCli: createLocalCliLinker(() => ({
    userDataDir: app.getPath('userData'),
    distDir: helperDistDir(),
  })),
});

/**
 * A LOCAL project's callback environment, for every terminal the app creates for
 * it: the socket its broker listener is bound to right now plus the linked CLI.
 * `undefined` while no listener is bound, so nothing is injected. Evaluated at
 * each terminal creation or control-channel attach, never cached.
 */
export function localCallbackEnvironment(projectId: string): CallbackEnvironmentSource {
  return localCallbackEnvironmentSource(projectId, {
    localSocketPath: (id) => callbackBroker.localSocketPath(id),
    userDataDir: () => app.getPath('userData'),
  });
}

export { ProviderRegistry } from './registry';
export { SessionManager } from './sessionManager';
